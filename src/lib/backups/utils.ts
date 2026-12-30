import type { BackupScheduleType, DatabaseRecord } from "./types";

export const BACKUP_SETTINGS_ID = "default";
export const BACKUP_PREFIX = "backups/database";
/** Uploaded backup files wait here while they are restored, and are deleted afterwards. */
export const BACKUP_UPLOAD_PREFIX = "backups/uploads";

/** The backup id a database export's own `r2_key` names, or null for anything else. */
export function backupIdFromR2Key(key: string): string | null {
	if (!key.startsWith(`${BACKUP_PREFIX}/`)) return null;
	const id = key.slice(BACKUP_PREFIX.length + 1).split("/")[0];
	return id || null;
}

/**
 * How long a backup may stay queued or running before it counts as interrupted.
 * A Worker invocation is killed without running its own error handler when the
 * export outlives the platform limits or a deployment replaces it, which leaves
 * the row unfinished forever. The maintenance cron and the backup list endpoint
 * apply this, so a stuck row heals within five minutes of the threshold. Half an
 * hour is far longer than the export of a large database takes, and well under
 * the daily schedule, so a slow backup is never marked failed while it runs.
 */
export const STALE_BACKUP_AFTER_MS = 30 * 60 * 1000;
export const STALE_BACKUP_ERROR = "Backup was interrupted before it finished";
/** Of a backup that Kite does not try again; `createScheduledBackupIfDue` knows such a nightly one by this text. */
export const GIVEN_UP_BACKUP_ERROR = "Backup was interrupted three times, so Kite stopped trying";

/** How long work that reads the database waits before it looks again whether a restore is over. */
export const RESTORE_POLL_SECONDS = 60;
export const HALF_DATABASE_ERROR =
	"The last restore did not finish, so the database is not complete. Restore the previous data from the admin overview, then make a new backup.";
export const REPLACED_DATABASE_ERROR =
	"The database was replaced by a restore before the list of mail files was complete. Make a new backup.";

/**
 * How long a delivery holds the backup it exports. A queue consumer on Workers runs for fifteen minutes at most, so
 * after that its holder has died; it is well under the time above, so a waiting message takes over before the check
 * gives the backup up.
 */
export const BACKUP_LEASE_MS = 15 * 60 * 1000;
/** How often a message that finds the backup held comes back after the lease. */
export const MAX_BACKUP_WAITS = 2;

/**
 * What a delivery may do with a backup: export it, wait for the delivery that holds it since `since`, or nothing. A
 * failed one is tried again, which is how the queue retries. One with a file was `exported`, whatever its status says:
 * a second delivery of an older release puts "running" or "failed" over a finished backup.
 */
export function backupRunAction(
	backup: { status: string; r2Key: string | null; since: number | null },
	now: number,
): "run" | "leased" | "exported" | "done" {
	if (backup.status === "completed") return "done";
	if (backup.r2Key) return "exported";
	return backup.status === "running" && backup.since !== null && now - backup.since < BACKUP_LEASE_MS
		? "leased"
		: "run";
}

/**
 * True for a queued or running backup whose own progress is older than the
 * threshold. The start time wins over the creation time, because a queued
 * backup that was picked up is judged by when it started.
 */
export function isStaleBackup(
	backup: { status: string; startedAt: Date | null; createdAt: Date | null },
	now: Date,
): boolean {
	if (backup.status !== "queued" && backup.status !== "running") return false;
	const since = backup.startedAt ?? backup.createdAt;
	if (!since) return false;
	return now.getTime() - since.getTime() > STALE_BACKUP_AFTER_MS;
}

/**
 * Tables that older backups may contain but that no longer exist. They are
 * stripped before validation so those backups stay restorable, and skipped by
 * the coverage check so a database that has not yet applied the migration
 * dropping them can still be backed up.
 */
export const RETIRED_BACKUP_TABLES = ["license_settings"];

export function dropRetiredBackupTables(value: unknown): void {
	if (!value || typeof value !== "object") return;
	const document = value as { tables?: unknown; includedTables?: unknown };
	if (document.tables && typeof document.tables === "object") {
		for (const table of RETIRED_BACKUP_TABLES) delete (document.tables as Record<string, unknown>)[table];
	}
	if (Array.isArray(document.includedTables)) {
		document.includedTables = document.includedTables.filter((table) => !RETIRED_BACKUP_TABLES.includes(table));
	}
}

export function isBackupDue(scheduleType: BackupScheduleType, scheduleValue: number | null, now: Date): boolean {
	if (scheduleType === "daily") return true;
	if (scheduleType === "weekly") return now.getUTCDay() === scheduleValue;
	return now.getUTCDate() === scheduleValue;
}

export function getUtcDayBounds(now: Date): { start: number; end: number } {
	const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
	return { start, end: start + 86_400_000 };
}

export function createBackupFilename(now: Date): string {
	return `kite-${now.toISOString().replace(/[:.]/g, "-")}.json`;
}

/** Booking events from backups written before slugs existed get the hex of their id, which is unique per event. */
export function fillBookingEventSlug(row: DatabaseRecord): void {
	if (row.slug === undefined && typeof row.id === "string")
		row.slug = Array.from(new TextEncoder().encode(row.id))
			.map((byte) => byte.toString(16).padStart(2, "0"))
			.join("");
}

export function isDatabaseRecord(value: unknown): value is DatabaseRecord {
	return !!value && typeof value === "object" && !Array.isArray(value);
}
