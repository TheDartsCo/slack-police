import {
	buildAdminReport,
	type ComplianceSummary,
} from "../messages/report.js";
import { indexUsers, resolveRefs } from "../scope/scope.js";
import { slackErrorCode } from "../slack/errors.js";
import type { SlackMessage } from "../slack/types.js";
import { applicableRules, assessUser, buildPopulation } from "./assess.js";
import type { AppDeps } from "./deps.js";

export async function summarizeCompliance(
	deps: Omit<AppDeps, "store">,
): Promise<{ summary: ComplianceSummary; names: Map<string, string> }> {
	const { dir, config, rules, log } = deps;
	const users = await dir.listUsers();
	const population = buildPopulation(users, config, rules);

	const counts = new Map<string, number>(rules.map((r) => [r.id, 0]));
	const incomplete: { userId: string; failures: string[] }[] = [];
	const names = new Map<string, string>();
	let inScope = 0;
	let complete = 0;

	for (const user of population.inScope) {
		const applicable = applicableRules(user.id, rules, population.ruleScopes);
		try {
			const failures = await assessUser(user, applicable, dir);
			inScope++;
			names.set(
				user.id,
				user.profile.realName || user.profile.displayName || user.id,
			);
			if (failures.length === 0) {
				complete++;
			} else {
				const ids = failures.map((f) => f.ruleId);
				incomplete.push({ userId: user.id, failures: ids });
				for (const id of ids) {
					counts.set(id, (counts.get(id) ?? 0) + 1);
				}
			}
		} catch (err) {
			log.warn(
				{
					userId: user.id,
					err: err instanceof Error ? err.message : String(err),
				},
				"admin report: could not assess person",
			);
		}
	}

	return {
		summary: {
			inScope,
			complete,
			incomplete,
			perRule: rules.map((r) => ({
				ruleId: r.id,
				count: counts.get(r.id) ?? 0,
			})),
		},
		names,
	};
}

export async function runAdminReport(deps: AppDeps): Promise<void> {
	const report = deps.config.admin_report;
	if (report === undefined) {
		return;
	}
	let msg: SlackMessage;
	try {
		const { summary } = await summarizeCompliance(deps);
		msg = buildAdminReport(summary, { dryRun: deps.config.dry_run });
	} catch (err) {
		deps.log.error(
			{ err: err instanceof Error ? err.message : String(err) },
			"admin report failed",
		);
		return;
	}

	if (report.channel !== undefined) {
		try {
			await deps.dir.postMessage(report.channel, msg);
		} catch (err) {
			const code = slackErrorCode(err);
			if (code === "not_in_channel" || code === "channel_not_found") {
				deps.log.error(
					{ channel: report.channel },
					"invite Profile Check to the admin channel: /invite @Profile Check",
				);
			} else {
				deps.log.error(
					{ err: err instanceof Error ? err.message : String(err) },
					"admin report failed",
				);
			}
		}
	}

	if (report.users !== undefined) {
		try {
			const index = indexUsers(await deps.dir.listUsers());
			const { ids, unknown, deactivated } = resolveRefs(report.users, index);
			for (const ref of unknown) {
				deps.log.warn(
					{ ref },
					`admin_report.users: "${ref}" matches nobody in this workspace`,
				);
			}
			for (const ref of deactivated) {
				deps.log.warn(
					{ ref },
					`admin_report.users: "${ref}" is a deactivated account`,
				);
			}
			for (const userId of ids ?? []) {
				try {
					const channel =
						deps.store.get(userId)?.dmChannelId ??
						(await deps.dir.openDm(userId));
					await deps.dir.postMessage(channel, msg);
				} catch (err) {
					deps.log.warn(
						{
							userId,
							err: err instanceof Error ? err.message : String(err),
						},
						"admin report: could not DM person",
					);
				}
			}
		} catch (err) {
			deps.log.error(
				{ err: err instanceof Error ? err.message : String(err) },
				"admin report failed",
			);
		}
	}
}
