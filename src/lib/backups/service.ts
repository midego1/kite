import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { backups, backupSettings } from "@/db/schema/backups";
import { missingColumnFromError } from "@/lib/auth/user-lookup-utils";
import { selectRow, selectRows } from "@/lib/db/pending-columns";
import { newId } from "@/lib/ids";
import { getStorage } from "@/lib/storage";
import { isActiveStoreAway } from "@/lib/storage/config-utils";
import { StorageOutOfReachError } from "@/lib/storage/out-of-reach";
import { changed, seconds } from "./objects-store";
import { queueBackupObjectsDelete, startPendingBackupObjectsCopies, stopTryingAgain } from "./objects";
import type { BackupObjectsRestoreResult, BackupObjectsView } from "./objects-types";
import {
	backupCompleteness,
	copyMark,
	endSearch,
	isListUnfinished,
	isObjectsRunActive,
	isStaleObjectsRun,
	isTryingAgain,
	parseObjectsRun,
	restoreResult,
	STALE_OBJECTS_ERROR,
} from "./objects-utils";
import type { BackupScheduleType, BackupTableGroupId } from "./types";
import { BACKUP_SETTINGS_ID, STALE_BACKUP_ERROR, getUtcDayBounds, isBackupDue, isStaleBackup } from "./utils";
import { parseExcludedBackupTableGroups } from "./table-groups";
import type { BackupHealth } from "./health-types";
import { summarizeBackupHealth } from "./health-utils";
import { planRetention } from "./retention-utils";
import { readRestoreJob } from "./restore-job-store";
import { summarizeRestoreJob } from "./restore-job-utils";

export async function getBackupSettings(env: CloudflareEnv) {
	// Read column by column: include_objects only exists from migration 0081.
	const settings = await selectRow(getDb(env), backupSettings, eq(backupSettings.id, BACKUP_SETTINGS_ID));
	return settings
		? { ...settings, excludedTableGroups: parseExcludedBackupTableGroups(settings.excludedTableGroups) }
		: undefined;
}

/** The backups the list shows, next to the few older ones that retention keeps. */
const LISTED_BACKUPS = 100;

/** The stored result without its examples: they hold storage keys, and `listMissingFiles` names them. */
function withoutSample(restore: string | null): string | null {
	if (!restore) return restore;
	try {
		return JSON.stringify({ ...(JSON.parse(restore) as BackupObjectsRestoreResult), sample: undefined });
	} catch {
		return null;
	}
}

/** The newest backups, and any older one that retention keeps, each with what it is known to hold. */
export async function listBackups(env: CloudflareEnv) {
	const settings = await getBackupSettings(env);
	// All of them while there is a limit, as `deleteExpiredBackups` does: what is kept, and why, depends on every row.
	const limit = settings?.retentionEnabled ? undefined : LISTED_BACKUPS;
	const rows = await selectRows(getDb(env), backups, undefined, limit, desc(backups.createdAt));
	const kept = settings?.retentionEnabled ? planRetention(rows, settings, new Date()).kept : new Map<string, never>();
	return rows
		.filter((row, index) => index < LISTED_BACKUPS || kept.has(row.id))
		.map(({ objectsCursor, ...row }) => {
			const mark = copyMark(parseObjectsRun(objectsCursor));
			const view: BackupObjectsView = {
				completeness: backupCompleteness({ ...row, objectsCursor }),
				objectsUnreachable: mark.unreachable ?? 0,
				objectsUnchecked: mark.unchecked ?? 0,
				objectsChanged: mark.changed ?? 0,
				objectsRecovered: mark.recovered ?? 0,
				objectsKept: mark.kept ?? 0,
				objectsSearchUnfinished: isListUnfinished(mark),
				objectsMissingUnknown: !!row.objectsMissing && !mark.exact,
				objectsWaiting: isTryingAgain({ ...row, objectsCursor }),
				kept: kept.get(row.id) ?? null,
			};
			return { ...row, objectsRestore: withoutSample(row.objectsRestore), ...view };
		});
}

/** Fails an unfinished backup that still is as it was read: one that was taken up or finished since stays. */
async function failUnfinished(
	env: CloudflareEnv,
	backup: { id: string; status: string; startedAt: Date | null },
	error: string,
): Promise<number> {
	return changed(
		env,
		"UPDATE backups SET status = 'failed', error = ?, completed_at = ? WHERE id = ? AND status = ? AND coalesce(started_at, -1) = ?",
		error,
		seconds(Date.now()),
		backup.id,
		backup.status,
		backup.startedAt ? seconds(backup.startedAt.getTime()) : -1,
	);
}

/** Fails a new backup whose message could not be queued. */
export async function failQueuedBackup(env: CloudflareEnv, id: string, error: string): Promise<void> {
	await failUnfinished(env, { id, status: "queued", startedAt: null }, error);
}

/**
 * Marks backups that stopped making progress as failed, and starts the mail file copies of full backups whose
 * runner stopped between the export and the copy. A killed invocation
 * never reaches the runner's own error handler, so without this a manual backup
 * would sit in "running" forever and refuse deletion. Runs from the five-minute
 * maintenance cron and from the list endpoint, so the admin page heals itself.
 */
export async function failStaleBackups(env: CloudflareEnv, now = new Date()): Promise<number> {
	const db = getDb(env);
	const unfinished = await selectRows(db, backups, inArray(backups.status, ["queued", "running"]));
	const stale = unfinished.filter((backup) => isStaleBackup(backup, now));
	let failed = 0;
	for (const backup of stale) failed += await failUnfinished(env, backup, STALE_BACKUP_ERROR);
	return failed + (await failStaleObjectRuns(env, now)) + (await startPendingBackupObjectsCopies(env, now));
}

/**
 * The same for copies and restores of a full backup's mail objects. An interrupted copy is failed (its database
 * backup stays usable, and Retry resumes it from its saved position); an interrupted restore goes back to completed
 * with what it did so far, so it can be started again. A copy that only waited to try some files again did look at
 * every file, so it is completed without them.
 */
async function failStaleObjectRuns(env: CloudflareEnv, now: Date): Promise<number> {
	let running;
	try {
		running = await getDb(env)
			.select({
				id: backups.id,
				objectsStatus: backups.objectsStatus,
				objectsUpdatedAt: backups.objectsUpdatedAt,
				objectsCursor: backups.objectsCursor,
			})
			.from(backups)
			.where(inArray(backups.objectsStatus, ["copying", "restoring"]));
	} catch (error) {
		// Before migration 0081 no backup has objects.
		if (missingColumnFromError(error)) return 0;
		throw error;
	}
	const stale = running.filter((backup) => isStaleObjectsRun(backup, now));
	for (const backup of stale) {
		const run = parseObjectsRun(backup.objectsCursor);
		const result = run?.run === "restore" ? restoreResult(run, now, true) : null;
		const failed = backup.objectsStatus === "copying" && !isTryingAgain(backup);
		const cursor = backup.objectsCursor;
		const ended = run?.run === "copy" && run.search ? endSearch(run) : null;
		await env.DB.prepare(
			`UPDATE backups SET objects_status = ?, error = coalesce(?, error), objects_restore = coalesce(?, objects_restore),
			 objects_updated_at = ?, objects_cursor = ? WHERE id = ? AND objects_status = ? AND coalesce(objects_cursor, '') = ?`,
		)
			.bind(
				failed ? "failed" : "completed",
				failed ? STALE_OBJECTS_ERROR : null,
				result ? JSON.stringify(result) : null,
				Math.floor(now.getTime() / 1000),
				ended ? JSON.stringify(ended) : cursor,
				backup.id,
				backup.objectsStatus,
				cursor ?? "",
			)
			.run();
	}
	return stale.length;
}

export async function createBackupRecord(
	env: CloudflareEnv,
	trigger: "manual" | "scheduled",
	createdByUserId?: string,
) {
	const id = newId("bak");
	// Only the columns of migration 0009: a Drizzle insert lists every column of the schema, so before migration 0081
	// it would name the objects_* columns and fail, stopping manual and scheduled backups alike.
	await env.DB.prepare(
		"INSERT INTO backups (id, status, `trigger`, created_by_user_id, created_at) VALUES (?, 'queued', ?, ?, ?)",
	)
		.bind(id, trigger, createdByUserId ?? null, Math.floor(Date.now() / 1000))
		.run();
	return id;
}

export async function createScheduledBackupIfDue(env: CloudflareEnv, now: Date): Promise<string | null> {
	const settings = await getBackupSettings(env);
	if (!settings?.enabled) return null;
	if (!isBackupDue(settings.scheduleType as BackupScheduleType, settings.scheduleValue, now)) return null;

	const { start, end } = getUtcDayBounds(now);
	const id = newId("bak");
	// One statement asks and writes, so a trigger that fires twice at once makes one backup. The columns as in
	// `createBackupRecord`.
	const created = await changed(
		env,
		`INSERT INTO backups (id, status, \`trigger\`, created_at)
		 SELECT ?, 'queued', 'scheduled', ? WHERE NOT EXISTS (
			SELECT 1 FROM backups WHERE \`trigger\` = 'scheduled' AND status IN ('queued', 'running', 'completed')
			 AND created_at >= ? AND created_at < ?)`,
		id,
		seconds(Date.now()),
		seconds(start),
		seconds(end),
	);
	return created ? id : null;
}

export async function updateBackupSettings(
	env: CloudflareEnv,
	input: {
		enabled: boolean;
		scheduleType: BackupScheduleType;
		scheduleValue: number | null;
		retentionEnabled: boolean;
		retentionDays: number;
		excludedTableGroups: BackupTableGroupId[];
		includeObjects: boolean;
	},
) {
	const { excludedTableGroups, includeObjects, ...settings } = input;
	const save = (values: Partial<typeof backupSettings.$inferInsert>) =>
		getDb(env)
			.update(backupSettings)
			.set({ ...values, excludedTableGroups: JSON.stringify(excludedTableGroups), updatedAt: new Date() })
			.where(eq(backupSettings.id, BACKUP_SETTINGS_ID));
	try {
		await save({ ...settings, includeObjects });
	} catch (error) {
		if (missingColumnFromError(error) !== "include_objects") throw error;
		// Before migration 0081 the switch cannot be on; everything else still saves, in one statement.
		if (includeObjects) throw new Error("Apply pending database migrations before backing up mail files.");
		await save(settings);
	}
}

/** A backup is still being made, copied or restored, so it cannot be deleted yet. */
export class BackupBusyError extends Error {}

export async function deleteBackup(env: CloudflareEnv, id: string): Promise<boolean> {
	const db = getDb(env);
	let backup = await selectRow(db, backups, eq(backups.id, id));
	if (!backup) return false;
	// An unfinished backup may still be writing to R2, so it is kept; an
	// interrupted one is never going to finish and can be removed like a failed
	// one. Listing marks it failed first, this check covers a direct delete.
	if (backup.status === "queued" || backup.status === "running") {
		if (!isStaleBackup(backup, new Date())) throw new BackupBusyError("A backup in progress cannot be deleted");
	}
	// The delete would skip that store without a word, and nothing would name the files left in it any more.
	if ((backup.r2Key || backup.objectsPrefix) && isActiveStoreAway((await getStorage(env)).config, "backups"))
		throw new StorageOutOfReachError();
	// After the refusals above, so a delete that is refused leaves the copy trying again.
	if (isTryingAgain(backup)) {
		await stopTryingAgain(env, id);
		backup = await selectRow(db, backups, eq(backups.id, id));
		if (!backup) return false;
	}
	if (isObjectsRunActive(backup) && !isStaleObjectsRun(backup, new Date()))
		throw new BackupBusyError("Wait until the mail files of this backup are copied or restored");
	if (backup.r2Key) await env.BUCKET.delete(backup.r2Key);
	await db.delete(backups).where(eq(backups.id, id));
	await queueBackupObjectsDelete(env, backup.objectsPrefix);
	return true;
}

/** Named columns, so the summary keeps working while a newer release's `backups` columns are not migrated yet. */
const HEALTH_COLUMNS = {
	id: backups.id,
	status: backups.status,
	trigger: backups.trigger,
	size: backups.size,
	error: backups.error,
	createdAt: backups.createdAt,
	startedAt: backups.startedAt,
	completedAt: backups.completedAt,
};

/** The latest successful backup, whether the latest finished one failed, and the schedule, for the admin overview. */
export async function getBackupHealth(env: CloudflareEnv): Promise<BackupHealth> {
	const db = getDb(env);
	const [[lastCompleted], [lastFinished], [running], settings, restoreJob, [lastAsked]] = await Promise.all([
		db
			.select(HEALTH_COLUMNS)
			.from(backups)
			.where(eq(backups.status, "completed"))
			.orderBy(desc(sql`coalesce(${backups.completedAt}, ${backups.createdAt})`))
			.limit(1),
		db
			.select(HEALTH_COLUMNS)
			.from(backups)
			.where(inArray(backups.status, ["completed", "failed"]))
			.orderBy(desc(sql`coalesce(${backups.completedAt}, ${backups.createdAt})`))
			.limit(1),
		db
			.select({ id: backups.id })
			.from(backups)
			.where(inArray(backups.status, ["queued", "running"]))
			.limit(1),
		getBackupSettings(env),
		readRestoreJob(env.BUCKET),
		// Not the safety backups Kite makes by itself, which never hold mail files. A copy still going is judged once
		// it is done; until then the backup before it is.
		selectRows(
			db,
			backups,
			and(
				eq(backups.status, "completed"),
				inArray(backups.trigger, ["manual", "scheduled"]),
				sql`coalesce(${backups.objectsStatus}, '') NOT IN ('pending', 'copying')`,
			),
			1,
			desc(backups.createdAt),
		).catch((error: unknown) => {
			// Before migration 0081 no backup has mail files.
			if (missingColumnFromError(error)) return [];
			throw error;
		}),
	]);
	return summarizeBackupHealth({
		lastAsked: lastAsked ?? null,
		lastCompleted: lastCompleted ?? null,
		lastFinished: lastFinished ?? null,
		inProgress: !!running,
		restore: summarizeRestoreJob(restoreJob?.job ?? null, Date.now()),
		automatic: settings
			? {
					enabled: settings.enabled,
					scheduleType: settings.scheduleType,
					retentionEnabled: settings.retentionEnabled,
					retentionDays: settings.retentionDays,
				}
			: null,
	});
}
