import type { BackupHealth, BackupHealthObjectsRow, BackupHealthRow } from "./health-types";
import { backupCompleteness, copyMark, parseObjectsRun } from "./objects-utils";

function iso(date: Date | null): string | null {
	return date ? date.toISOString() : null;
}

/**
 * Summarises backups for the admin overview: the latest successful one with
 * its size and duration, and a failure when the latest finished run failed
 * (a later success clears it).
 */
export function summarizeBackupHealth(input: {
	lastCompleted: BackupHealthRow | null;
	lastFinished: BackupHealthRow | null;
	lastAsked?: BackupHealthObjectsRow | null;
	inProgress: boolean;
	automatic: BackupHealth["automatic"];
	restore?: BackupHealth["restore"];
}): BackupHealth {
	const { lastCompleted, lastFinished } = input;
	const lastSuccess =
		lastCompleted && lastCompleted.completedAt
			? {
					id: lastCompleted.id,
					trigger: lastCompleted.trigger,
					completedAt: lastCompleted.completedAt.toISOString(),
					size: lastCompleted.size,
					durationMs: lastCompleted.startedAt
						? Math.max(0, lastCompleted.completedAt.getTime() - lastCompleted.startedAt.getTime())
						: null,
				}
			: null;
	const lastFailure =
		lastFinished?.status === "failed"
			? {
					id: lastFinished.id,
					trigger: lastFinished.trigger,
					failedAt: iso(lastFinished.completedAt ?? lastFinished.createdAt) ?? "",
					error: lastFinished.error,
				}
			: null;
	const incomplete = incompleteBackup(input.lastAsked ?? null);
	return {
		level: lastFailure ? "failed" : incomplete ? "incomplete" : lastSuccess ? "ok" : "none",
		lastSuccess,
		lastFailure,
		incomplete,
		inProgress: input.inProgress,
		automatic: input.automatic,
		restore: input.restore ?? null,
	};
}

function incompleteBackup(row: BackupHealthObjectsRow | null): BackupHealth["incomplete"] {
	if (!row || backupCompleteness(row) !== "incomplete") return null;
	return {
		id: row.id,
		notCopied: row.objectsFailed ?? 0,
		unreachable: copyMark(parseObjectsRun(row.objectsCursor)).unreachable ?? 0,
		copyFailed: row.objectsStatus === "failed",
	};
}

/** What is wrong with the latest backup, in one sentence. */
export function incompleteBackupText(incomplete: NonNullable<BackupHealth["incomplete"]>): string {
	if (incomplete.copyFailed) return "Copying its mail files stopped before it finished.";
	const files = `${incomplete.notCopied.toLocaleString()} mail ${incomplete.notCopied === 1 ? "file is" : "files are"}`;
	const { notCopied, unreachable } = incomplete;
	const why = "because the file storage could not be reached";
	if (unreachable <= 0) return `${files} not in it.`;
	return unreachable < notCopied
		? `${files} not in it, ${unreachable.toLocaleString()} of them ${why}.`
		: `${files} not in it ${why}.`;
}

/** "850 ms", "12 s", "3 min 5 s", "1 h 2 min". */
export function formatBackupDuration(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)} ms`;
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds} s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return seconds % 60 ? `${minutes} min ${seconds % 60} s` : `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
}
