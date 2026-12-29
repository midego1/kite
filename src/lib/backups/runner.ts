import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { backups } from "@/db/schema/backups";
import { selectRows } from "@/lib/db/pending-columns";
import { createLogger } from "@/lib/logger.mjs";
import { getStorage } from "@/lib/storage";
import { isActiveStoreAway } from "@/lib/storage/config-utils";
import { writeBackupObject } from "./backup-writer";
import { streamDatabaseRecords } from "./export";
import {
	markBackupObjectsCopyFailed,
	markBackupObjectsNotStarted,
	queueBackupObjectsDelete,
	startBackupObjectsCopy,
} from "./objects";
import { planRetention } from "./retention-utils";
import { claimBackupRun, completeBackupRun, discardExport, failBackupRun } from "./run-claim";
import { createScheduledBackupIfDue, getBackupSettings } from "./service";
import { BACKUP_PREFIX, createBackupFilename } from "./utils";

const log = createLogger("backups");

/**
 * Exports the database for `backupId`. A message can be delivered twice, also at the same moment, so the row is
 * claimed first, and everything written to it afterwards counts only while the claim holds (`run-claim.ts`).
 */
export async function runDatabaseBackup(env: CloudflareEnv, backupId: string, waits = 0): Promise<void> {
	const run = await claimBackupRun(env, backupId, waits);
	if (!run) return;
	let includeObjects = false;
	let r2Key: string;
	let completed: boolean;
	try {
		const settings = await getBackupSettings(env);
		includeObjects = settings?.includeObjects === true;
		const chunks = await streamDatabaseRecords(env.DB, settings?.excludedTableGroups ?? []);
		// Named after the claim, so no other run writes to this file.
		const filename = createBackupFilename(run.startedAt);
		r2Key = `${BACKUP_PREFIX}/${backupId}/${filename}`;
		const object = await writeBackupObject(env.BUCKET, r2Key, chunks, {
			httpMetadata: { contentType: "application/json" },
			customMetadata: { backupId },
		});
		completed = await completeBackupRun(env, run, { filename, r2Key, size: object.size }, includeObjects);
	} catch (error) {
		await failBackupRun(env, run, error instanceof Error ? error.message : "Backup failed");
		throw error;
	}
	if (completed) await afterBackup(env, backupId, includeObjects, run.startedAt);
	else await discardExport(env, run, r2Key);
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

export async function runScheduledDatabaseBackup(env: CloudflareEnv, now: Date): Promise<void> {
	const backupId = await createScheduledBackupIfDue(env, now);
	if (backupId) {
		await runDatabaseBackup(env, backupId);
		return;
	}
	await deleteExpiredBackups(env);
}

/**
 * Removes the backups past the retention limit, except the few `planRetention` keeps. Nothing is removed while the
 * store backups are in is out of reach: the rows would go and their files stay behind, so the next run does it.
 */
export async function deleteExpiredBackups(env: CloudflareEnv): Promise<number> {
	const settings = await getBackupSettings(env);
	if (!settings?.retentionEnabled) return 0;
	if (isActiveStoreAway((await getStorage(env)).config, "backups")) return 0;
	const db = getDb(env);
	const rows = await selectRows(db, backups);
	const { expired } = planRetention(rows, settings, new Date());
	for (const backup of rows.filter((row) => expired.includes(row.id))) {
		if (backup.r2Key) await env.BUCKET.delete(backup.r2Key);
		await db.delete(backups).where(eq(backups.id, backup.id));
		await queueBackupObjectsDelete(env, backup.objectsPrefix);
	}
	return expired.length;
}
