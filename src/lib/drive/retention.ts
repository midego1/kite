import { and, eq, isNotNull, lte, or, isNull, not, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { inJsonArray } from "@/db/chunk-utils";
import { driveItems, driveSettings } from "@/db/schema/drive";
import { databaseState } from "@/lib/backups/restore-job-store";
import { isSameDatabase, mayCleanUp } from "@/lib/backups/restore-job-utils";
import { createLogger } from "@/lib/logger.mjs";
import { purgeDriveItems } from "./access";
import { driveTablesReady } from "./errors";
import { getDriveSettings } from "./quota";
import { trashCutoff } from "./settings-utils";
import type { DriveRow } from "./types";
import { DRIVE_UPLOAD_RESUME_MS } from "./upload-utils";

const log = createLogger("drive");

const BATCH_SIZE = 100;
const MAX_PASSES = 20;
/** How long the purge waits for storage it cannot reach, after an item's time is up. A store may never come back. */
const GIVE_UP_AFTER_MS = 14 * 24 * 60 * 60_000;

/** When the settings last changed: trash a shorter retention makes due all at once are not overdue before that. */
async function settingsChangedAt(db: ReturnType<typeof getDb>): Promise<number> {
	const [row] = await db.select({ at: driveSettings.updatedAt }).from(driveSettings).limit(1);
	return row?.at.getTime() ?? 0;
}

/** A restore of the database began while the purge ran, so the rows it read may not be those that stay. */
class RestoreStartedError extends Error {}

export type PurgeResult = { trashed: number; uploads: number };

/**
 * The daily Drive job: deletes items that have been in the trash longer than the retention (rows and
 * stored objects, with everything inside a folder), and aborts uploads nobody finished in time. Passes
 * repeat until nothing is left, up to a cap, so a large backlog clears in one run. What the storage does
 * not delete stays for a later run without holding up the rest, until `GIVE_UP_AFTER_MS` past its time: then the item goes
 * and its object is written down (`recordLeftFiles`), so a store that is gone for good does not keep it for ever.
 *
 * It does nothing while the database is restored or half restored, nor for a week after (`mayCleanUp`), and stops when a
 * restore begins: a file that was in the trash when the backup was made can be in use now, or in a newer backup, and no
 * backup holds Drive's files.
 */
export async function purgeDrive(env: CloudflareEnv, now = new Date()): Promise<PurgeResult> {
	const result: PurgeResult = { trashed: 0, uploads: 0 };
	const database = await databaseState(env);
	const check = async () => {
		if (!isSameDatabase(database, await databaseState(env))) throw new RestoreStartedError();
	};
	try {
		const waits = !mayCleanUp(database, now.getTime());
		if (!waits && (await driveTablesReady(env))) await purgeDue(env, now, result, check);
		else if (waits) log.info("drive.purge_skipped", { reason: "restore" });
	} catch (error) {
		if (!(error instanceof RestoreStartedError)) throw error;
		log.info("drive.purge_skipped", { reason: "restore", ...result });
	}
	return result;
}

async function purgeDue(env: CloudflareEnv, now: Date, result: PurgeResult, check: () => Promise<void>) {
	const db = getDb(env);
	const cutoff = trashCutoff(now, (await getDriveSettings(env)).trashRetentionDays);
	const staleUpload = new Date(now.getTime() - DRIVE_UPLOAD_RESUME_MS);
	const kept = new Set<string>();
	const giveUpBefore = now.getTime() - GIVE_UP_AFTER_MS;
	const purge = async (rows: DriveRow[], dueAt: (row: DriveRow) => number, kind: keyof PurgeResult) => {
		const gone = new Set<string>();
		for (const giveUp of [false, true]) {
			const some = rows.filter((row) => !gone.has(row.id) && dueAt(row) <= giveUpBefore === giveUp);
			if (!some.length) continue;
			const removed = await purgeDriveItems(env, some, giveUp, check);
			for (const id of removed.kept) kept.add(id);
			// One may lie in a folder of the first group, which took it along.
			for (const id of removed.removed) gone.add(id);
			result[kind] += removed.count;
		}
	};
	const retention = now.getTime() - cutoff.getTime();
	const changedAt = await settingsChangedAt(db);
	const trashDue = (row: DriveRow) => Math.max((row.trashedAt?.getTime() ?? 0) + retention, changedAt);
	const uploadDue = (row: DriveRow) =>
		row.uploadExpiresAt?.getTime() ?? row.createdAt.getTime() + DRIVE_UPLOAD_RESUME_MS;
	// In no fixed order, so items that have to wait do not take every pass of every run from the ones behind them.
	const anyOrder = sql`random()`;
	for (let pass = 0; pass < MAX_PASSES; pass += 1) {
		const notKept = kept.size ? not(inJsonArray(driveItems.id, [...kept])) : undefined;
		const trashed = await db
			.select()
			.from(driveItems)
			.where(and(isNotNull(driveItems.trashedAt), lte(driveItems.trashedAt, cutoff), notKept))
			.orderBy(anyOrder)
			.limit(BATCH_SIZE);
		const uploads = await db
			.select()
			.from(driveItems)
			.where(
				and(
					eq(driveItems.status, "uploading"),
					or(
						lte(driveItems.uploadExpiresAt, now),
						and(isNull(driveItems.uploadExpiresAt), lte(driveItems.createdAt, staleUpload)),
					),
					notKept,
				),
			)
			.orderBy(anyOrder)
			.limit(BATCH_SIZE);
		await purge(trashed, trashDue, "trashed");
		await purge(uploads, uploadDue, "uploads");
		if (trashed.length < BATCH_SIZE && uploads.length < BATCH_SIZE) break;
	}
	if (kept.size) log.warn("drive.purge_waiting", { items: kept.size });
}
