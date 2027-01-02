import { newId } from "@/lib/ids";
import { writeBackupObject } from "./backup-writer";
import { streamDatabaseSnapshot } from "./export";
import { databaseState } from "./restore-job-store";
import type { RestoreStatement } from "./restore-types";
import type { KeptBackupRecord, SafetyBackup, SafetyBackupTrigger } from "./safety-types";
import { BACKUP_PREFIX, createBackupFilename, HALF_DATABASE_ERROR } from "./utils";

/**
 * Saves a full snapshot to R2 before a restore or a migration changes the
 * database, and lists it on the Backups page. Written with plain SQL against
 * the original `backups` columns so it works on a database that has not been
 * migrated yet.
 */
export async function createSafetyBackup(
	env: CloudflareEnv,
	trigger: SafetyBackupTrigger,
	userId?: string | null,
): Promise<SafetyBackup> {
	const id = newId("bak");
	const startedAt = Math.floor(Date.now() / 1000);
	const chunks = await streamDatabaseSnapshot(env.DB);
	const filename = `${trigger}-${createBackupFilename(new Date())}`;
	const r2Key = `${BACKUP_PREFIX}/${id}/${filename}`;
	const object = await writeBackupObject(env.BUCKET, r2Key, chunks, {
		httpMetadata: { contentType: "application/json" },
		customMetadata: { backupId: id, trigger },
	});
	const record = {
		id,
		trigger,
		r2Key,
		filename,
		size: object.size,
		createdByUserId: userId ?? null,
		createdAt: startedAt,
		completedAt: Math.floor(Date.now() / 1000),
	};
	const backupsTable = await env.DB.prepare(
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'backups'",
	).first<{ name: string }>();
	if (backupsTable) {
		// Migrations can be applied to what a restore left half done; a backup of that must not pass for a good one.
		const half = (await databaseState(env)).state === "half";
		await env.DB.prepare(
			"INSERT INTO backups (id, status, `trigger`, r2_key, filename, size, error, created_by_user_id, created_at, started_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT id FROM users WHERE id = ?), ?, ?, ?)",
		)
			.bind(
				id,
				half ? "failed" : "completed",
				trigger,
				r2Key,
				filename,
				object.size,
				half ? HALF_DATABASE_ERROR : null,
				record.createdByUserId,
				startedAt,
				startedAt,
				record.completedAt,
			)
			.run();
	}
	return record;
}

/**
 * Lists a completed backup that a restore must keep: its safety backup and the one it restores. Where the restore
 * leaves the list alone, or only adds to it, their rows are there and stay as they are now, except for the link to their
 * creator, which went when the users did. One that is `replaced`
 * loses them: then the row is written as it was, with its objects_* columns if it is a full backup (they exist: a
 * restore runs only on a migrated database), since without them its mail files would be hidden and their copies
 * orphaned. The creator is only linked when that user exists in the restored data.
 */
export function createKeptBackupRecordStatement(record: KeptBackupRecord, replaced: boolean): RestoreStatement {
	const insert = `INSERT ${replaced ? "OR REPLACE " : ""}INTO backups`;
	const listed = replaced ? "" : " ON CONFLICT(id) DO UPDATE SET created_by_user_id = excluded.created_by_user_id";
	const objects = record.objects;
	if (objects)
		return {
			sql: `${insert} (id, status, \`trigger\`, r2_key, filename, size, error, created_by_user_id, created_at, started_at, completed_at, objects_status, objects_prefix, objects_count, objects_size, objects_missing, objects_failed, objects_cursor, objects_restore, objects_updated_at) VALUES (?, 'completed', ?, ?, ?, ?, NULL, (SELECT id FROM users WHERE id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)${listed}`,
			params: [
				record.id,
				record.trigger,
				record.r2Key,
				record.filename,
				record.size,
				record.createdByUserId,
				record.createdAt,
				record.startedAt,
				record.completedAt,
				objects.status,
				objects.prefix,
				objects.count,
				objects.size,
				objects.missing,
				objects.failed,
				objects.cursor,
				objects.restore,
				objects.updatedAt,
			],
		};
	return {
		sql: `${insert} (id, status, \`trigger\`, r2_key, filename, size, error, created_by_user_id, created_at, started_at, completed_at) VALUES (?, 'completed', ?, ?, ?, ?, NULL, (SELECT id FROM users WHERE id = ?), ?, ?, ?)${listed}`,
		params: [
			record.id,
			record.trigger,
			record.r2Key,
			record.filename,
			record.size,
			record.createdByUserId,
			record.createdAt,
			record.startedAt,
			record.completedAt,
		],
	};
}
