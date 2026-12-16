import { and, eq, gte, inArray, lt, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { getDb } from "@/db";
import {
	auditLogs,
	autoReplyDeliveries,
	loginChallenges,
	outboundJobs,
	passwordResetTokens,
	sessions,
	webhookDeliveries,
} from "@/db/schema";
import { agentActions } from "@/db/schema/agent-auto-read";
import { aiSummaries } from "@/db/schema/agent-summaries";
import { assistantEmailRequests } from "@/db/schema/assistant-email";
import { MCP_TOOL_CALL_ACTION } from "@/lib/mcp/audit";
import { UNSUBSCRIBE_ONE_CLICK_ACTION } from "@/lib/email/one-click-attempts-utils";
import { pruneMcpOAuth } from "@/lib/mcp/oauth/service";
import type { PruningPolicy, PruningResult } from "./pruning-types";
import {
	MCP_AUDIT_DAILY_MAX_BATCHES,
	MCP_AUDIT_SLICE_MS,
	PRUNABLE_OUTBOUND_JOB_STATUSES,
	PRUNABLE_WEBHOOK_DELIVERY_STATUSES,
	PRUNING_BATCH_SIZE,
	PRUNING_MAX_BATCHES_PER_TABLE,
	PRUNING_POLICY,
	getRetentionCutoff,
	shouldContinuePruning,
} from "./pruning-utils";

type Db = ReturnType<typeof getDb>;
type PrunableTable = SQLiteTable & { id: SQLiteColumn };

async function pruneInBatches(
	db: Db,
	table: PrunableTable,
	where: SQL | undefined,
	maxBatches = PRUNING_MAX_BATCHES_PER_TABLE,
): Promise<number> {
	let total = 0;
	let batches = 0;
	for (;;) {
		// D1 has no DELETE ... LIMIT, so each batch deletes by a bounded id subquery.
		const deleted = await db
			.delete(table)
			.where(inArray(table.id, db.select({ id: table.id }).from(table).where(where).limit(PRUNING_BATCH_SIZE)))
			.returning({ id: table.id });
		total += deleted.length;
		batches += 1;
		if (!shouldContinuePruning(deleted.length, batches, PRUNING_BATCH_SIZE, maxBatches)) return total;
	}
}

/**
 * The MCP tool call rows that crossed the retention cutoff in the last `MCP_AUDIT_SLICE_MS`: a bounded range of
 * `audit_logs_action_created_idx` (migration 0087; `audit_logs_created_idx` before it), so each run reads only
 * those rows, not every older audit row.
 * @public Test-only: exported so the query plan can be checked.
 */
export function mcpAuditSliceCondition(cutoff: Date): SQL {
	return and(
		gte(auditLogs.createdAt, new Date(cutoff.getTime() - MCP_AUDIT_SLICE_MS)),
		lt(auditLogs.createdAt, cutoff),
		eq(auditLogs.action, MCP_TOOL_CALL_ACTION),
	)!;
}

/**
 * MCP tool call audit rows that just passed their retention, from the five-minute cron: one row per call can
 * outgrow the daily run's budget. Up to 5,000 rows per run (about 1.4 million a day) from a 15-minute slice of
 * the `created_at` index; anything left over (heavier bursts, missed runs) goes in the daily run.
 */
export async function pruneMcpToolCallAudit(
	env: CloudflareEnv,
	now = new Date(),
	policy: PruningPolicy = PRUNING_POLICY,
): Promise<number> {
	const cutoff = getRetentionCutoff(now, policy.mcpToolCallAuditDays);
	if (!cutoff) return 0;
	return pruneInBatches(getDb(env), auditLogs, mcpAuditSliceCondition(cutoff));
}

/**
 * A `queued`/`running` assistant-by-email request whose queue consumer never finished (docs/specs/
 * assistant-by-email.md §12): its raw R2 object is deleted and the row is marked `failed` so the raw key is never
 * read again, but the row itself is left for the 30-day sweep below, like any other finished request.
 */
export async function pruneStaleAssistantEmailRequests(
	env: CloudflareEnv,
	now = new Date(),
	policy: PruningPolicy = PRUNING_POLICY,
): Promise<number> {
	const cutoff = getRetentionCutoff(now, policy.assistantEmailStaleRawDays);
	if (!cutoff) return 0;
	const db = getDb(env);
	const stale = await db
		.select({ id: assistantEmailRequests.id, rawR2Key: assistantEmailRequests.rawR2Key })
		.from(assistantEmailRequests)
		.where(
			and(inArray(assistantEmailRequests.status, ["queued", "running"]), lt(assistantEmailRequests.createdAt, cutoff)),
		)
		.limit(PRUNING_BATCH_SIZE);
	for (const row of stale) {
		if (row.rawR2Key) await env.BUCKET.delete(row.rawR2Key).catch((error) => console.error("Stale raw delete", error));
		await db
			.update(assistantEmailRequests)
			.set({ status: "failed", reason: "stale", rawR2Key: null })
			.where(eq(assistantEmailRequests.id, row.id));
	}
	return stale.length;
}

/**
 * The calendar change log past its retention, oldest first, in batches. Each batch first raises `pruned_seq` to the
 * last row it deletes, in the same transaction, so a state the log can no longer answer is always refused. Nothing
 * to do before migration 0118.
 */
export async function pruneCalendarChanges(
	env: CloudflareEnv,
	now = new Date(),
	policy: PruningPolicy = PRUNING_POLICY,
): Promise<number> {
	const cutoff = getRetentionCutoff(now, policy.calendarChangesDays);
	if (!cutoff) return 0;
	const cutoffSeconds = Math.floor(cutoff.getTime() / 1000);
	const due = `SELECT seq FROM calendar_changes WHERE created_at < ? ORDER BY seq LIMIT ${PRUNING_BATCH_SIZE}`;
	let total = 0;
	for (let batch = 0; batch < PRUNING_MAX_BATCHES_PER_TABLE; batch++) {
		const counted = await env.DB.prepare(`SELECT count(*) AS rows FROM (${due})`)
			.bind(cutoffSeconds)
			.first<{ rows: number }>()
			.catch((error: unknown) => {
				if (/no such table/i.test(String(error))) return null;
				throw error;
			});
		const rows = counted?.rows ?? 0;
		if (rows === 0) return total;
		await env.DB.batch([
			env.DB.prepare(
				`UPDATE calendar_change_state SET pruned_seq = max(pruned_seq, coalesce((SELECT max(seq) FROM (${due})), 0)) WHERE id = 1`,
			).bind(cutoffSeconds),
			env.DB.prepare(`DELETE FROM calendar_changes WHERE seq IN (${due})`).bind(cutoffSeconds),
		]);
		total += rows;
		if (rows < PRUNING_BATCH_SIZE) return total;
	}
	return total;
}

/**
 * How long one pass over the mail change log may run: every message write logs a row (about four per message over
 * its life), so the log is pruned within a time budget rather than a row cap, from the daily run (any backlog) and the
 * five-minute cron (what expired since), and an import or a busy install cannot outgrow it.
 */
export const MAIL_CHANGES_DAILY_BUDGET_MS = 60_000;
export const MAIL_CHANGES_FREQUENT_BUDGET_MS = 15_000;

/**
 * The mail change log (migration 0120) past its retention, oldest first, in batches until none is left or `budgetMs`
 * has passed. Each batch first records, per mailbox, the newest row it deletes in `mail_change_floors`, in the same
 * transaction, so a JMAP state that needs a deleted row is always refused while the states of mailboxes with nothing
 * deleted after them stay good. A batch reads only the oldest rows by `seq` (no index on the time), since the log is
 * written in time order. Nothing to do before migration 0120.
 */
export async function pruneMailChanges(
	env: CloudflareEnv,
	now = new Date(),
	policy: PruningPolicy = PRUNING_POLICY,
	budgetMs = MAIL_CHANGES_DAILY_BUDGET_MS,
): Promise<number> {
	const started = Date.now();
	const cutoff = getRetentionCutoff(now, policy.mailChangesDays);
	if (!cutoff) return 0;
	const cutoffSeconds = Math.floor(cutoff.getTime() / 1000);
	const due = `SELECT seq FROM (SELECT seq, created_at FROM mail_changes ORDER BY seq LIMIT ${PRUNING_BATCH_SIZE}) WHERE created_at < ?`;
	// The idle case, every five minutes: the oldest row alone says whether anything is due.
	const oldest = await env.DB.prepare("SELECT created_at AS createdAt FROM mail_changes ORDER BY seq LIMIT 1")
		.first<{ createdAt: number }>()
		.catch((error: unknown) => {
			if (/no such table/i.test(String(error))) return null;
			throw error;
		});
	if (!oldest || oldest.createdAt >= cutoffSeconds) return 0;
	let total = 0;
	while (Date.now() - started < budgetMs) {
		const counted = await env.DB.prepare(`SELECT count(*) AS rows FROM (${due})`)
			.bind(cutoffSeconds)
			.first<{ rows: number }>();
		const rows = counted?.rows ?? 0;
		if (rows === 0) break;
		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO mail_change_floors (mailbox_id, seq)
				SELECT mailbox_id, max(seq) FROM mail_changes WHERE seq IN (${due}) GROUP BY mailbox_id
				ON CONFLICT(mailbox_id) DO UPDATE SET seq = max(seq, excluded.seq)`,
			).bind(cutoffSeconds),
			env.DB.prepare(`DELETE FROM mail_changes WHERE seq IN (${due})`).bind(cutoffSeconds),
		]);
		total += rows;
		if (rows < PRUNING_BATCH_SIZE) break;
	}
	// A deleted mailbox has no readers left to refuse; a held key (`<mailbox id>~held`, 0121) goes with its mailbox.
	if (total > 0)
		await env.DB.prepare(
			`DELETE FROM mail_change_floors WHERE (CASE WHEN mailbox_id LIKE '%~held' THEN substr(mailbox_id, 1, length(mailbox_id) - 5)
				ELSE mailbox_id END) NOT IN (SELECT id FROM mailboxes)`,
		).run();
	return total;
}

/**
 * Delete operational rows past their retention so D1 stays small and indexes stay hot.
 * Every table is pruned independently, and a failure in one does not stop the others.
 */
export async function runDatabasePruning(
	env: CloudflareEnv,
	now = new Date(),
	policy: PruningPolicy = PRUNING_POLICY,
): Promise<PruningResult> {
	const db = getDb(env);
	const result: PruningResult = {};
	try {
		result.assistant_email_stale_raw = await pruneStaleAssistantEmailRequests(env, now, policy);
	} catch (error) {
		console.error("Pruning assistant_email_stale_raw failed", error);
	}
	try {
		result.calendar_changes = await pruneCalendarChanges(env, now, policy);
	} catch (error) {
		console.error("Pruning calendar_changes failed", error);
	}
	try {
		result.mail_changes = await pruneMailChanges(env, now, policy);
	} catch (error) {
		console.error("Pruning mail_changes failed", error);
	}
	try {
		// MCP over OAuth: expired codes and tokens, grants without a live refresh token and unused registrations.
		result.mcp_oauth_grants = await pruneMcpOAuth(env, now);
	} catch (error) {
		console.error("Pruning mcp_oauth failed", error);
	}
	const jobs: Array<[string, PrunableTable, number, (cutoff: Date) => SQL | undefined, number?]> = [
		[
			"outbound_jobs",
			outboundJobs,
			policy.outboundJobsDays,
			(cutoff) =>
				and(inArray(outboundJobs.status, [...PRUNABLE_OUTBOUND_JOB_STATUSES]), lt(outboundJobs.updatedAt, cutoff)),
		],
		[
			"webhook_deliveries",
			webhookDeliveries,
			policy.webhookDeliveriesDays,
			(cutoff) =>
				and(
					inArray(webhookDeliveries.status, [...PRUNABLE_WEBHOOK_DELIVERY_STATUSES]),
					lt(webhookDeliveries.createdAt, cutoff),
				),
		],
		[
			"auto_reply_deliveries",
			autoReplyDeliveries,
			policy.autoReplyDeliveriesDays,
			(cutoff) => lt(autoReplyDeliveries.sentAt, cutoff),
		],
		["sessions", sessions, policy.expiredSessionsDays, (cutoff) => lt(sessions.expiresAt, cutoff)],
		[
			"login_challenges",
			loginChallenges,
			policy.expiredLoginChallengesDays,
			(cutoff) => lt(loginChallenges.expiresAt, cutoff),
		],
		[
			"password_reset_tokens",
			passwordResetTokens,
			policy.expiredPasswordResetTokensDays,
			(cutoff) => lt(passwordResetTokens.expiresAt, cutoff),
		],
		[
			// The backlog the five-minute slices missed; it reads the older audit rows once a day.
			"mcp_tool_call_audit_logs",
			auditLogs,
			policy.mcpToolCallAuditDays,
			(cutoff) => and(eq(auditLogs.action, MCP_TOOL_CALL_ACTION), lt(auditLogs.createdAt, cutoff)),
			MCP_AUDIT_DAILY_MAX_BATCHES,
		],
		[
			"unsubscribe_audit_logs",
			auditLogs,
			policy.unsubscribeAuditDays,
			(cutoff) => and(eq(auditLogs.action, UNSUBSCRIBE_ONE_CLICK_ACTION), lt(auditLogs.createdAt, cutoff)),
		],
		["agent_actions", agentActions, policy.agentActionsDays, (cutoff) => lt(agentActions.createdAt, cutoff)],
		[
			"assistant_email_requests",
			assistantEmailRequests,
			policy.assistantEmailRequestsDays,
			(cutoff) => lt(assistantEmailRequests.createdAt, cutoff),
		],
		[
			"ai_summaries",
			aiSummaries,
			policy.staleSummariesDays,
			// Out of date since before the cutoff: a summarised message of the conversation arrived after the summary.
			(cutoff) =>
				and(
					eq(aiSummaries.kind, "thread"),
					lt(aiSummaries.updatedAt, cutoff),
					sql`exists (select 1 from messages where messages.mailbox_id = ${aiSummaries.mailboxId} and coalesce(messages.thread_id, messages.id) = ${aiSummaries.threadKey} and messages.status in ('received', 'sent', 'archived') and messages.created_at > ${aiSummaries.updatedAt} and messages.created_at < ${Math.floor(cutoff.getTime() / 1000)})`,
				),
		],
	];
	for (const [name, table, days, where, maxBatches] of jobs) {
		const cutoff = getRetentionCutoff(now, days);
		if (!cutoff) continue;
		try {
			result[name] = await pruneInBatches(db, table, where(cutoff), maxBatches);
		} catch (error) {
			console.error(`Pruning ${name} failed`, error);
		}
	}
	return result;
}
