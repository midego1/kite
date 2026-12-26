import { and, eq, isNotNull, lte, or, isNull, not } from "drizzle-orm";
import { getDb } from "@/db";
import { inJsonArray } from "@/db/chunk-utils";
import { driveItems } from "@/db/schema/drive";
import { createLogger } from "@/lib/logger.mjs";
import { deleteReachableDriveItems } from "./access";
import { driveTablesReady } from "./errors";
import { getDriveSettings } from "./quota";
import { trashCutoff } from "./settings-utils";
import type { DriveRow } from "./types";
import { DRIVE_UPLOAD_RESUME_MS } from "./upload-utils";

const log = createLogger("drive");

const BATCH_SIZE = 100;
const MAX_PASSES = 20;

export type PurgeResult = { trashed: number; uploads: number };

/**
 * The daily Drive job: deletes items that have been in the trash longer than the retention (rows and
 * stored objects, with everything inside a folder), and aborts uploads nobody finished in time. Passes
 * repeat until nothing is left, up to a cap, so a large backlog clears in one run. What is on a store that cannot be
 * reached stays for a later run, and does not hold up the rest.
 */
export async function purgeDrive(env: CloudflareEnv, now = new Date()): Promise<PurgeResult> {
	if (!(await driveTablesReady(env))) return { trashed: 0, uploads: 0 };
	const db = getDb(env);
	const cutoff = trashCutoff(now, (await getDriveSettings(env)).trashRetentionDays);
	const staleUpload = new Date(now.getTime() - DRIVE_UPLOAD_RESUME_MS);
	const result: PurgeResult = { trashed: 0, uploads: 0 };
	const kept = new Set<string>();
	const purge = async (rows: DriveRow[]) => {
		if (!rows.length) return 0;
		const removed = await deleteReachableDriveItems(env, rows);
		for (const id of removed.kept) kept.add(id);
		return removed.count;
	};
	for (let pass = 0; pass < MAX_PASSES; pass += 1) {
		const notKept = kept.size ? not(inJsonArray(driveItems.id, [...kept])) : undefined;
		const trashed = await db
			.select()
			.from(driveItems)
			.where(and(isNotNull(driveItems.trashedAt), lte(driveItems.trashedAt, cutoff), notKept))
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
			.limit(BATCH_SIZE);
		result.trashed += await purge(trashed);
		result.uploads += await purge(uploads);
		if (trashed.length < BATCH_SIZE && uploads.length < BATCH_SIZE) break;
	}
	if (kept.size) log.warn("drive.purge_waiting", { items: kept.size });
	return result;
}
