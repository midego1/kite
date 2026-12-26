import type { BackupObjectsView } from "./objects-types";
import { backupCompleteness, isObjectsRunActive } from "./objects-utils";

/** How much longer than the limit a backup is kept that may not be complete, or that nothing newer asks to replace. */
const EXTRA_DAYS = 30;
const DAY_MS = 86_400_000;

type Row = Parameters<typeof backupCompleteness>[0] & { id: string; createdAt: Date };

export type RetentionPlan = {
	expired: string[];
	/** Backups past their age that are kept all the same, and why. */
	kept: Map<string, NonNullable<BackupObjectsView["kept"]>>;
};

/**
 * Which backups the retention limit removes. Age alone never removes the last good one, so on top of the backups
 * within the limit at most three are kept, which is also the most storage this can cost:
 *
 * 1. the newest backup whose database export finished;
 * 2. the newest complete full backup, for as long as full backups are on, and `EXTRA_DAYS` longer once they are off;
 * 3. the newest full backup of which Kite cannot tell whether it is complete (`unknown`), while no complete one is
 *    newer, for `EXTRA_DAYS`: long enough for a backup made since to settle it, and never for good on a guess.
 */
export function planRetention(
	rows: Row[],
	settings: { retentionDays: number; includeObjects: boolean },
	now: Date,
): RetentionPlan {
	const cutoff = now.getTime() - settings.retentionDays * DAY_MS;
	const newestFirst = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
	const exported = newestFirst.find((row) => row.status === "completed");
	const full = newestFirst.filter((row) => row.objectsStatus !== null);
	const complete = full.find((row) => backupCompleteness(row) === "complete");
	const unknown = full.find((row) => backupCompleteness(row) === "unknown");
	const withinExtra = (row: Row) => row.createdAt.getTime() >= cutoff - EXTRA_DAYS * DAY_MS;
	// A database backup beside a complete full one is not "the last complete backup" as well.
	const sayComplete = (row: Row) => backupCompleteness(row) === "complete" && (!complete || row === complete);
	const plan: RetentionPlan = { expired: [], kept: new Map() };
	for (const row of newestFirst) {
		if (row.createdAt.getTime() >= cutoff || isObjectsRunActive(row)) continue;
		if (row.status !== "completed" && row.status !== "failed") continue;
		if (row === complete && (settings.includeObjects || withinExtra(row))) plan.kept.set(row.id, "complete");
		else if (row === unknown && withinExtra(row) && !(complete && complete.createdAt > row.createdAt))
			plan.kept.set(row.id, "unknown");
		else if (row === exported) plan.kept.set(row.id, sayComplete(row) ? "complete" : "database");
		else plan.expired.push(row.id);
	}
	return plan;
}
