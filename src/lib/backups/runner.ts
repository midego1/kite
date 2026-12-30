import { getDb } from "@/db";
import { backups } from "@/db/schema/backups";
import { selectRows } from "@/lib/db/pending-columns";
import { createLogger } from "@/lib/logger.mjs";
import { getStorage } from "@/lib/storage";
import { isActiveStoreAway } from "@/lib/storage/config-utils";
import { removeBackup } from "./backup-delete";
import { writeBackupObject } from "./backup-writer";
import { streamDatabaseRecords } from "./export";
import {
	clearRestoreTests,
	markBackupObjectsCopyFailed,
	markBackupObjectsNotStarted,
	startBackupObjectsCopy,
} from "./objects";
import { backupRunMessage } from "./queue-utils";
import type { BackupRunMessage } from "./queue-types";
import { databaseState, restoreIsUnderWay } from "./restore-job-store";
import type { DatabaseState } from "./restore-job-types";
import { isSameDatabase } from "./restore-job-utils";
import { planRetention } from "./retention-utils";
import {
	claimBackupRun,
	completeBackupRun,
	completeExportedBackup,
	discardExport,
	failBackupRun,
	requeueBackupRun,
} from "./run-claim";
import { createScheduledBackupIfDue, failQueuedBackup, getBackupSettings } from "./service";
import { BACKUP_PREFIX, createBackupFilename, HALF_DATABASE_ERROR, RESTORE_POLL_SECONDS } from "./utils";

const log = createLogger("backups");

/** The database was restored while a backup of it was made, so what was read may be half of it. */
class DatabaseChangedError extends Error {}

/** Sends the message again for when the restore that runs may be over. */
async function runAfterRestore(env: CloudflareEnv, message: BackupRunMessage): Promise<void> {
	log.info("backup.waits_for_restore", { backupId: message.backupId });
	await env.OUTBOUND_QUEUE.send(message, { delaySeconds: RESTORE_POLL_SECONDS });
}

async function assertSameDatabase(env: CloudflareEnv, before: DatabaseState): Promise<void> {
	if (!isSameDatabase(before, await databaseState(env))) throw new DatabaseChangedError();
}

/** The queue consumer for `backup.run`. */
export async function processBackupRunMessage(env: CloudflareEnv, message: BackupRunMessage): Promise<void> {
	const { backupId, waits, scheduledAt } = message;
	if (!scheduledAt) return runDatabaseBackup(env, backupId, waits);
	const created = await createScheduledBackup(env, new Date(scheduledAt));
	if (!created) return;
	try {
		await env.OUTBOUND_QUEUE.send(backupRunMessage(created));
	} catch (error) {
		// Failed, so that this message makes another one when it comes again.
		await failQueuedBackup(env, created, "Could not queue the backup");
		throw error;
	}
}

/**
 * Exports the database for `backupId`. A message can be delivered twice, also at the same moment, so the row is
 * claimed first, and everything written to it afterwards counts only while the claim holds (`run-claim.ts`).
 *
 * While the database is restored it waits, and an export that a restore overtook is thrown away and made again: the
 * restore itself waits for nobody. What a restore left half done is not worth a backup, so that one fails.
 */
async function runDatabaseBackup(env: CloudflareEnv, backupId: string, waits = 0): Promise<void> {
	const before = await databaseState(env);
	if (before.state === "restoring") return runAfterRestore(env, backupRunMessage(backupId, waits));
	const run = await claimBackupRun(env, backupId, waits);
	if (!run) return;
	if (run === "exported") return finishExportedBackup(env, backupId, before);
	if (before.state === "half") return failBackupRun(env, run, HALF_DATABASE_ERROR);
	let includeObjects = false;
	let completed: boolean;
	// Named after the claim, so no other run writes to this file.
	const filename = createBackupFilename(run.startedAt);
	const r2Key = `${BACKUP_PREFIX}/${backupId}/${filename}`;
	try {
		const settings = await getBackupSettings(env);
		includeObjects = settings?.includeObjects === true;
		const chunks = await streamDatabaseRecords(env.DB, settings?.excludedTableGroups ?? []);
		const object = await writeBackupObject(env.BUCKET, r2Key, chunks, {
			httpMetadata: { contentType: "application/json" },
			customMetadata: { backupId },
		});
		await assertSameDatabase(env, before);
		completed = await completeBackupRun(env, run, { filename, r2Key, size: object.size }, includeObjects);
	} catch (error) {
		if (await isOvertaken(env, before, error)) {
			// The waits are for a run that another delivery holds, so they stay as they are.
			try {
				if (await requeueBackupRun(env, run)) await runAfterRestore(env, backupRunMessage(backupId, waits));
			} finally {
				await discardExport(env, run, r2Key);
			}
			return;
		}
		await failBackupRun(env, run, error instanceof Error ? error.message : "Backup failed");
		throw error;
	}
	if (completed) await afterBackup(env, backupId, includeObjects, run.startedAt);
	else await discardExport(env, run, r2Key);
}

/** Whether an export failed because of a restore: tables that are emptied under it can also make it stop. */
async function isOvertaken(env: CloudflareEnv, before: DatabaseState, error: unknown): Promise<boolean> {
	if (error instanceof DatabaseChangedError) return true;
	return databaseState(env).then(
		(after) => !isSameDatabase(before, after),
		() => false,
	);
}

/**
 * For a backup that has its file and is not called completed. It never exports: what is not certain stays as it is, and
 * the queue tries a storage that did not answer again. Whether it holds mail files is a setting, so that is asked of a
 * whole database only.
 */
async function finishExportedBackup(env: CloudflareEnv, backupId: string, before: DatabaseState): Promise<void> {
	if (before.state === "half") return;
	const includeObjects = (await getBackupSettings(env))?.includeObjects === true;
	if (!isSameDatabase(before, await databaseState(env))) return runAfterRestore(env, backupRunMessage(backupId));
	const startedAt = await completeExportedBackup(env, backupId, includeObjects);
	if (startedAt) await afterBackup(env, backupId, includeObjects, startedAt);
}

/**
 * The database backup is complete and usable before these run, so their failures never mark it failed (and a
 * retried message never exports it again): a copy that cannot start is marked failed on its own and can be retried
 * from the Backups page, and retention runs again with the next backup or the daily cron.
 */
async function afterBackup(env: CloudflareEnv, backupId: string, includeObjects: boolean, startedAt: Date) {
	if (includeObjects) {
		try {
			if (!(await startBackupObjectsCopy(env, backupId, startedAt))) await markBackupObjectsNotStarted(env, backupId);
		} catch (error) {
			log.warn("backup.objects_start_failed", { backupId, error });
			await markBackupObjectsCopyFailed(env, backupId);
		}
	}
	try {
		await deleteExpiredBackups(env);
	} catch (error) {
		log.warn("backup.retention_failed", { backupId, error });
	}
}

/**
 * Records the backup the schedule asks for at `at`, or null when none is due. The schedule is read from the database,
 * so while that is restored the question waits as well. One that a restore left half done gets a row that failed.
 */
async function createScheduledBackup(env: CloudflareEnv, at: Date): Promise<string | null> {
	const before = await databaseState(env);
	if (before.state === "half") {
		// Not made, but in the list, where the owner looks for it.
		const skipped = await createScheduledBackupIfDue(env, at);
		if (skipped) await failQueuedBackup(env, skipped, HALF_DATABASE_ERROR);
		log.warn("backup.scheduled_skipped", { restoreId: before.restoreId });
		return null;
	}
	const backupId = before.state === "whole" ? await createScheduledBackupIfDue(env, at) : null;
	if (!backupId && !isSameDatabase(before, await databaseState(env)))
		await runAfterRestore(env, { ...backupRunMessage(""), scheduledAt: at.getTime() });
	return backupId;
}

export async function runScheduledDatabaseBackup(env: CloudflareEnv, now: Date): Promise<void> {
	await clearRestoreTests(env, now);
	const backupId = await createScheduledBackup(env, now);
	if (backupId) {
		await runDatabaseBackup(env, backupId);
		return;
	}
	await deleteExpiredBackups(env);
}

/**
 * Removes the backups past the retention limit, except the few `planRetention` keeps. Nothing is removed while the
 * store backups are in is out of reach: the rows would go and their files stay behind, so the next run does it. Nor
 * while the database is restored: what is kept depends on every row, and then only some of them are there.
 */
export async function deleteExpiredBackups(env: CloudflareEnv): Promise<number> {
	const settings = await getBackupSettings(env);
	if (!settings?.retentionEnabled) return 0;
	if (isActiveStoreAway((await getStorage(env)).config, "backups")) return 0;
	if (await restoreIsUnderWay(env)) return 0;
	const db = getDb(env);
	const rows = await selectRows(db, backups);
	const { expired } = planRetention(rows, settings, new Date());
	for (const backup of rows.filter((row) => expired.includes(row.id))) await removeBackup(env, backup);
	return expired.length;
}
