import { createLogger } from "@/lib/logger.mjs";
import { changed, seconds } from "./objects-store";
import { backupRunMessage } from "./queue-utils";
import { BACKUP_LEASE_MS, backupRunAction, MAX_BACKUP_WAITS } from "./utils";

const log = createLogger("backups");

/**
 * The export of a backup by one delivery of its message. `startedAt` is also its claim: every delivery that takes the
 * row writes a later one, so a row that still has it is nobody else's.
 */
export type BackupRun = { id: string; startedAt: Date };

type ClaimRow = { status: string; r2Key: string | null; startedAt: number | null; createdAt: number | null };

/**
 * Takes the backup for this delivery over the exact state it read, as `claimStep` does for the copy of the mail files,
 * so two deliveries never export it both. One that finds it held comes back once the lease runs out, since the holder
 * may have died; null then, and when there is nothing left to do. It comes back `MAX_BACKUP_WAITS` times (`waits` so
 * far): an export that ends its worker every time must not be taken over for ever, so the check fails it at last.
 */
export async function claimBackupRun(env: CloudflareEnv, backupId: string, waits: number): Promise<BackupRun | null> {
	const row = await env.DB.prepare(
		"SELECT status, r2_key AS r2Key, started_at AS startedAt, created_at AS createdAt FROM backups WHERE id = ?",
	)
		.bind(backupId)
		.first<ClaimRow>();
	if (!row) return null;
	const now = Date.now();
	const since = row.startedAt ?? row.createdAt;
	const heldSince = since === null ? null : since * 1000;
	const action = backupRunAction({ status: row.status, r2Key: row.r2Key, since: heldSince }, now);
	if (action === "done") return null;
	if (action === "run") {
		// Whole seconds, so one that follows a failure in the same second still gets a claim of its own.
		const startedAt = Math.max(seconds(now), (row.startedAt ?? 0) + 1);
		const taken = await changed(
			env,
			`UPDATE backups SET status = 'running', started_at = ?, completed_at = NULL, error = NULL
			 WHERE id = ? AND status = ? AND r2_key IS NULL AND coalesce(started_at, -1) = ?`,
			startedAt,
			backupId,
			row.status,
			row.startedAt ?? -1,
		);
		if (taken) return { id: backupId, startedAt: new Date(startedAt * 1000) };
	}
	const free = action === "leased" ? heldSince! + BACKUP_LEASE_MS : now + BACKUP_LEASE_MS;
	log.info("backup.run_held", { backupId, waits });
	if (waits < MAX_BACKUP_WAITS)
		await env.OUTBOUND_QUEUE.send(backupRunMessage(backupId, waits + 1), {
			delaySeconds: Math.max(30, seconds(free - now) + 5),
		});
	return null;
}

/**
 * Records the finished export, and in the same statement that its mail files are still to be copied: should the
 * runner die right after it, the five-minute check starts the copy (`startPendingBackupObjectsCopies`). A run the
 * check gave up for its age still counts when nobody took it over. False when the row is gone or someone else's.
 */
export async function completeBackupRun(
	env: CloudflareEnv,
	run: BackupRun,
	file: { filename: string; r2Key: string; size: number },
	includeObjects: boolean,
): Promise<boolean> {
	// Before migration 0081 there is no objects_status, and no backup with mail files.
	const saved = await changed(
		env,
		`UPDATE backups SET status = 'completed', filename = ?, r2_key = ?, size = ?, completed_at = ?, error = NULL
		 ${includeObjects ? ", objects_status = 'pending'" : ""}
		 WHERE id = ? AND started_at = ? AND status IN ('running', 'failed') AND r2_key IS NULL`,
		file.filename,
		file.r2Key,
		file.size,
		seconds(Date.now()),
		run.id,
		seconds(run.startedAt.getTime()),
	);
	return saved > 0;
}

/** Records that this run failed. A backup that finished, or that another delivery works on, stays as it is. */
export async function failBackupRun(env: CloudflareEnv, run: BackupRun, error: string): Promise<void> {
	await changed(
		env,
		"UPDATE backups SET status = 'failed', error = ?, completed_at = ? WHERE id = ? AND status = 'running' AND started_at = ?",
		error,
		seconds(Date.now()),
		run.id,
		seconds(run.startedAt.getTime()),
	);
}

/** Removes the file of a run that lost its row, unless the row names it after all. */
export async function discardExport(env: CloudflareEnv, run: BackupRun, r2Key: string): Promise<void> {
	log.warn("backup.run_superseded", { backupId: run.id });
	try {
		const row = await env.DB.prepare("SELECT r2_key AS r2Key FROM backups WHERE id = ?")
			.bind(run.id)
			.first<{ r2Key: string | null }>();
		if (row?.r2Key !== r2Key) await env.BUCKET.delete(r2Key);
	} catch (error) {
		log.warn("backup.export_left_in_storage", { backupId: run.id, error });
	}
}
