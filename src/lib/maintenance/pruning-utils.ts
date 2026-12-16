import type { PruningPolicy } from "./pruning-types";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Rows removed per DELETE, and the most batches one table may take per run, so a backlog drains over several days. */
export const PRUNING_BATCH_SIZE = 500;
export const PRUNING_MAX_BATCHES_PER_TABLE = 10;
/**
 * MCP tool call audit rows: the five-minute run deletes only rows that crossed the retention cutoff in the last
 * 15 minutes, a range of the `created_at` index, so it never reads the older audit history (there is no index on
 * `action`). The daily run sweeps whatever that missed, with a larger budget.
 */
export const MCP_AUDIT_SLICE_MS = 15 * 60 * 1000;
export const MCP_AUDIT_DAILY_MAX_BATCHES = 100;

/**
 * Retention for operational rows that nothing reads once they are old.
 * Days count from the column each pruner filters on; 0 means "as soon as expired".
 */
export const PRUNING_POLICY: PruningPolicy = {
	// Finished send jobs keep the full message payload; the message row itself stays.
	outboundJobsDays: 30,
	// The webhook delivery log in Settings only needs recent history.
	webhookDeliveriesDays: 30,
	// Auto-replies are throttled per recipient for 24 hours, so older rows are never consulted.
	autoReplyDeliveriesDays: 7,
	// Expired credentials are already rejected; a short grace keeps them visible for debugging.
	expiredSessionsDays: 1,
	expiredLoginChallengesDays: 1,
	expiredPasswordResetTokensDays: 1,
	// The agent audit log; undo windows are far shorter, so older rows are history only.
	agentActionsDays: 180,
	// Conversation summaries that have been out of date this long (a newer message arrived) are not coming back.
	staleSummariesDays: 30,
	// One audit row per MCP tool call; a quarter of history is enough to trace what a key did. Pruned every five
	// minutes by pruneMcpToolCallAudit (the rows that just expired) and by the daily run (any backlog).
	mcpToolCallAuditDays: 90,
	// One-click unsubscribe requests (`message.unsubscribe_one_click`): the limiter reads ten minutes, Activity shows
	// recent history; older rows only tie a person to the lists they left.
	unsubscribeAuditDays: 30,
	assistantEmailRequestsDays: 30,
	assistantEmailStaleRawDays: 7,
	// The calendar's change log (migration 0118): an app that has not read it for this long fetches its window again.
	calendarChangesDays: 30,
	// The mail change log (migration 0120): a JMAP client that has not synced for this long reads its mail again.
	mailChangesDays: 30,
};

export const PRUNABLE_OUTBOUND_JOB_STATUSES = ["sent", "failed", "cancelled"] as const;
export const PRUNABLE_WEBHOOK_DELIVERY_STATUSES = ["delivered", "exhausted", "failed"] as const;

/** Rows older than this instant are due for pruning. Invalid or negative day counts never prune. */
export function getRetentionCutoff(now: Date, days: number): Date | null {
	if (!Number.isFinite(days) || days < 0) return null;
	const time = now.getTime();
	if (!Number.isFinite(time)) return null;
	return new Date(time - days * DAY_MS);
}

/** Whether another batch is worth running: the previous one was full and the per-table budget remains. */
export function shouldContinuePruning(
	deletedInBatch: number,
	batchesRun: number,
	batchSize = PRUNING_BATCH_SIZE,
	maxBatches = PRUNING_MAX_BATCHES_PER_TABLE,
): boolean {
	return deletedInBatch >= batchSize && batchesRun < maxBatches;
}
