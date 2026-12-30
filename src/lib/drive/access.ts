import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb, type AppDatabase } from "@/db";
import { chunkArray, inJsonArray, runInChunks } from "@/db/chunk-utils";
import { driveItems, driveShares } from "@/db/schema/drive";
import { databaseState } from "@/lib/backups/restore-job-store";
import { isSameDatabase } from "@/lib/backups/restore-job-utils";
import { createLogger } from "@/lib/logger.mjs";
import { auditLogInserts } from "@/lib/mailboxes/audit";
import { DEFAULT_STORE_ID } from "@/lib/storage";
import { DELETE_TIMEOUT_MS } from "@/lib/storage/delete-objects";
import { deleteFromBucket } from "@/lib/storage/s3-bucket";
import { removeFromStore, StorageOutOfReachError } from "@/lib/storage/out-of-reach";
import type { KiteBucket } from "@/lib/storage/types";
import { FILES_LEFT_ACTION } from "./audit-utils";
import { DriveRefusal } from "./errors";
import { DRIVE_MAX_DEPTH } from "./name-utils";
import { abortMultipart, bucketOfItem } from "./objects";
import { writeDriveChange } from "./revisions";
import type { DriveRole, DriveRow } from "./types";

type Db = ReturnType<typeof getDb>;

const log = createLogger("drive");

export async function getDriveItem(db: Db, id: string): Promise<DriveRow | null> {
	const [item] = await db.select().from(driveItems).where(eq(driveItems.id, id)).limit(1);
	return item ?? null;
}

/**
 * The ids of an item and its ancestors, found by one recursive query instead of a parent walk. Depth is
 * capped, so a parent cycle in restored data ends instead of looping.
 */
const chainIds = (id: string) => sql`(WITH RECURSIVE chain(id, parent_id, depth) AS (
	SELECT id, parent_id, 0 FROM drive_items WHERE id = ${id}
	UNION ALL
	SELECT d.id, d.parent_id, chain.depth + 1 FROM drive_items d JOIN chain ON d.id = chain.parent_id WHERE chain.depth < ${DRIVE_MAX_DEPTH - 1}
) SELECT id FROM chain)`;

/** Ancestors from the root down to (and including) the item. Stops at a missing parent. */
export async function getDriveChain(db: Db, item: DriveRow): Promise<DriveRow[]> {
	const rows = await db
		.select()
		.from(driveItems)
		.where(sql`${driveItems.id} IN ${chainIds(item.id)}`);
	const byId = new Map(rows.map((row) => [row.id, row]));
	const chain: DriveRow[] = [];
	const seen = new Set<string>();
	for (let current: DriveRow | undefined = byId.get(item.id) ?? item; current && !seen.has(current.id);) {
		chain.unshift(current);
		seen.add(current.id);
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}
	return chain;
}

/** The highest role among shares with the user on the given items, or null. */
async function sharedRole(db: Db, userId: string, itemIds: string[]): Promise<DriveRole | null> {
	if (!itemIds.length) return null;
	const shares = await db
		.select({ role: driveShares.role })
		.from(driveShares)
		.where(and(eq(driveShares.userId, userId), inArray(driveShares.itemId, itemIds)));
	if (shares.some((share) => share.role === "edit")) return "edit";
	return shares.length ? "view" : null;
}

/**
 * The user's role on an item. A share on any ancestor applies to everything beneath it. A trashed item
 * or trashed ancestor is invisible unless `allowTrashed` (the owner's Trash view and restore), and an
 * upload in progress is visible to nobody but the upload routes.
 */
export async function getDriveRole(
	db: Db,
	userId: string,
	item: DriveRow,
	options: { allowTrashed?: boolean; allowUploading?: boolean } = {},
): Promise<{ role: DriveRole | null; chain: DriveRow[] }> {
	if (item.status !== "ready" && !options.allowUploading) return { role: null, chain: [] };
	const chain = await getDriveChain(db, item);
	if (!options.allowTrashed && chain.some((entry) => entry.trashedAt)) return { role: null, chain };
	if (item.ownerId === userId) return { role: "owner", chain };
	const role = await sharedRole(
		db,
		userId,
		chain.filter((entry) => entry.ownerId === item.ownerId).map((entry) => entry.id),
	);
	return { role, chain };
}

/** The ids of every descendant of the given folders, without the folders themselves. */
const descendantIds = (rootIds: string[]) => sql`(WITH RECURSIVE tree(id, depth) AS (
	SELECT id, 1 FROM drive_items WHERE ${inJsonArray(sql`parent_id`, rootIds)}
	UNION ALL
	SELECT d.id, tree.depth + 1 FROM drive_items d JOIN tree ON d.parent_id = tree.id WHERE tree.depth < ${DRIVE_MAX_DEPTH}
) SELECT id FROM tree)`;

/** @public Exercised by the bundled unit tests. */
export async function collectDriveDescendants(db: Db, rootIds: string[]): Promise<DriveRow[]> {
	if (!rootIds.length) return [];
	const rows = await db
		.select()
		.from(driveItems)
		.where(sql`${driveItems.id} IN ${descendantIds(rootIds)}`);
	const roots = new Set(rootIds);
	return rows.filter((row) => !roots.has(row.id));
}

/** How many levels lie below an item (0 for a file or an empty folder). */
export async function subtreeHeight(env: CloudflareEnv, itemId: string): Promise<number> {
	const row = await env.DB.prepare(
		`WITH RECURSIVE tree(id, depth) AS (
			SELECT id, 1 FROM drive_items WHERE parent_id = ?
			UNION ALL
			SELECT d.id, tree.depth + 1 FROM drive_items d JOIN tree ON d.parent_id = tree.id WHERE tree.depth < ?
		) SELECT coalesce(max(depth), 0) AS height FROM tree`,
	)
		.bind(itemId, DRIVE_MAX_DEPTH)
		.first<{ height: number }>();
	return Number(row?.height ?? 0);
}

/**
 * Of the given folder ids, those that are trashed or sit under a trashed folder: one recursive query for
 * the whole page instead of a walk per row.
 */
export async function hiddenFolderIds(env: CloudflareEnv, folderIds: string[]): Promise<Set<string>> {
	const ids = [...new Set(folderIds)];
	if (!ids.length) return new Set();
	const result = await env.DB.prepare(
		`WITH RECURSIVE up(start, id, parent_id, trashed_at, depth) AS (
			SELECT id, id, parent_id, trashed_at, 0 FROM drive_items WHERE id IN (SELECT value FROM json_each(?))
			UNION ALL
			SELECT up.start, d.id, d.parent_id, d.trashed_at, up.depth + 1 FROM drive_items d JOIN up ON d.id = up.parent_id WHERE up.depth < ?
		) SELECT DISTINCT start FROM up WHERE trashed_at IS NOT NULL`,
	)
		.bind(JSON.stringify(ids), DRIVE_MAX_DEPTH - 1)
		.all<{ start: string }>();
	return new Set(result.results.map((row) => row.start));
}

/** Drops rows that sit under a trashed folder; only the folder itself carries `trashedAt`. */
export async function withoutTrashedAncestors(env: CloudflareEnv, rows: DriveRow[]): Promise<DriveRow[]> {
	const hidden = await hiddenFolderIds(
		env,
		rows.flatMap((row) => (row.parentId ? [row.parentId] : [])),
	);
	return rows.filter((row) => !row.parentId || !hidden.has(row.parentId));
}

/**
 * What happens to files whose object cannot be deleted now, because their store is out of reach or refuses it: `refuse`
 * removes the rows of the files that were deleted, nothing else, and throws; `keep` leaves those rows (and the folders
 * above them) for later, `leave` removes the rows and writes down the objects that stay behind.
 */
type Undeletable = "refuse" | "keep" | "leave";

/** Tells the page that the person may choose to go on (`leaveFiles`). */
const FILES_NOT_DELETED = "FILES_NOT_DELETED";

/**
 * Permanently removes items, their descendants and the stored objects, for a person. Each file is deleted from the store
 * its row names; rows go after their objects, so a failure leaves rows to retry rather than orphans. When a file cannot be
 * deleted now it refuses with 503 and removes only the rows of files whose object is gone, unless the person chose to
 * leave those files behind. While the database is restored it refuses: a restore that is undone brings the rows back, and no
 * backup holds the files.
 */
export async function deleteDriveItems(
	env: CloudflareEnv,
	roots: DriveRow[],
	options: { actorUserId: string; leaveFiles: boolean },
): Promise<number> {
	const before = await databaseState(env);
	const check = async () => {
		if (before.state === "whole" && isSameDatabase(before, await databaseState(env))) return;
		throw new DriveRefusal(409, "The database is being restored, so nothing was deleted. Try again when that is done.");
	};
	const undeletable = options.leaveFiles ? "leave" : "refuse";
	return (await removeDriveItems(env, roots, undeletable, options.actorUserId, check)).count;
}

/**
 * `deleteDriveItems` for the daily job, which goes on without the files it cannot delete now: with `giveUp` it leaves
 * their objects behind, else those rows and the folders above them stay for a later run and are in `kept`. `check` runs
 * once every row is read, right before the first file is deleted; it throws to stop there.
 */
export function purgeDriveItems(env: CloudflareEnv, roots: DriveRow[], giveUp: boolean, check: () => Promise<void>) {
	return removeDriveItems(env, roots, giveUp ? "leave" : "keep", null, check);
}

async function removeDriveItems(
	env: CloudflareEnv,
	roots: DriveRow[],
	undeletable: Undeletable,
	actorUserId: string | null,
	check?: () => Promise<void>,
): Promise<{ count: number; kept: ReadonlySet<string>; removed: string[] }> {
	const db = getDb(env);
	const descendants = await collectDriveDescendants(
		db,
		roots.filter((row) => row.kind === "folder").map((row) => row.id),
	);
	const byId = new Map([...roots, ...descendants].map((row) => [row.id, row]));
	const kept = new Set<string>();
	await check?.();
	const { left, deleted } = await deleteDriveObjects(env, [...byId.values()], undeletable === "refuse");
	// One statement (the ids go as one JSON value), in one batch with the raise of whoever saw the rows, read while
	// they are still there, and with the note of what stays behind: either both are written or neither.
	const removeRows = (ids: string[], leftBehind: DriveRow[] = []) =>
		writeDriveChange(
			env,
			[...leftFilesNotes(db, leftBehind, actorUserId), db.delete(driveItems).where(inJsonArray(driveItems.id, ids))],
			{
				items: roots.map((row) => row.id),
				before: true,
			},
		);
	if (left.length && undeletable === "refuse") {
		// Restored from the trash, a file whose object is gone would open as "not found".
		if (deleted.length) await removeRows(deleted.map((file) => file.id));
		const which = `${left.length === 1 ? "1 file" : `${left.length} files`}${deleted.length ? "" : ", so nothing was deleted from Drive"}`;
		throw new DriveRefusal(503, `The file storage did not delete ${which}. Try again in a moment.`, FILES_NOT_DELETED);
	}
	const leftBehind = undeletable === "leave" ? left : [];
	if (undeletable === "keep")
		for (const file of left)
			for (let row: DriveRow | undefined = file; row && !kept.has(row.id); row = byId.get(row.parentId ?? ""))
				kept.add(row.id);
	const ids = [...byId.keys()].filter((id) => !kept.has(id));
	if (!ids.length) return { count: 0, kept, removed: [] };
	await removeRows(ids, leftBehind);
	if (leftBehind.length)
		log.warn("drive.files_left_in_storage", { files: leftBehind.length, chosen: actorUserId !== null });
	return { count: ids.length, kept, removed: ids };
}

const LEFT_FILES_PER_AUDIT_ROW = 100;

function unfinishedUploads(files: DriveRow[]) {
	const uploads = files.flatMap(({ status, objectKey, uploadId }) =>
		status === "uploading" && uploadId ? [{ object: objectKey, uploadId }] : [],
	);
	return uploads.length ? { uploads } : {};
}

/**
 * Writes down the objects that stay in their store once their rows are gone, because after that nothing else names them.
 * An administrator finds them under Activity and can delete them at the provider; an unfinished upload has no object
 * yet, so its parts are found by its upload id.
 */
function leftFilesNotes(db: AppDatabase, files: DriveRow[], actorUserId: string | null) {
	const byStore = Map.groupBy(files, (file) => file.storeId ?? DEFAULT_STORE_ID);
	const entries = [...byStore].flatMap(([storeId, stored]) =>
		chunkArray(stored, LEFT_FILES_PER_AUDIT_ROW).map((some) => ({
			actorUserId,
			action: FILES_LEFT_ACTION,
			metadata: {
				storeId,
				files: some.length,
				...(actorUserId ? {} : { cleanUp: true }),
				objects: some.map((file) => file.objectKey),
				...unfinishedUploads(some),
			},
		})),
	);
	return auditLogInserts(db, entries);
}

/**
 * Aborts unfinished uploads and deletes stored files, each on the store its row names: the ones it did, and `left`.
 * Every store is looked up before anything is deleted: with `allOrNothing` a store known to be out of reach stops it there.
 */
async function deleteDriveObjects(
	env: CloudflareEnv,
	rows: DriveRow[],
	allOrNothing: boolean,
): Promise<{ left: DriveRow[]; deleted: DriveRow[] }> {
	const stored = rows.filter((row) => row.kind === "file" && row.objectKey);
	const left: DriveRow[] = [];
	const deleted: DriveRow[] = [];
	const deletions: { files: DriveRow[]; bucket: KiteBucket }[] = [];
	for (const files of Map.groupBy(stored, (row) => row.storeId ?? DEFAULT_STORE_ID).values()) {
		try {
			const bucket = await bucketOfItem(env, files[0]);
			if (bucket) deletions.push({ files, bucket });
		} catch (error) {
			if (!(error instanceof StorageOutOfReachError)) throw error;
			left.push(...files);
		}
	}
	if (left.length && allOrNothing) return { left, deleted };
	for (const { files, bucket } of deletions) {
		const outcome = await removeFromStore(
			bucket,
			files,
			(file) => file.objectKey!,
			(some, onDeleted) => deleteFrom(bucket, some, onDeleted),
		);
		if (outcome.left.length) log.warn("drive.delete_failed", { files: outcome.left.length, error: outcome.error });
		left.push(...outcome.left);
		const failed = new Set(outcome.left);
		deleted.push(...files.filter((file) => !failed.has(file)));
	}
	return { left, deleted };
}

async function deleteFrom(bucket: KiteBucket, files: DriveRow[], onDeleted: (key: string) => void): Promise<void> {
	for (const file of files)
		if (file.status === "uploading" && file.uploadId && bucket.resumeMultipartUpload)
			await abortMultipart(bucket.resumeMultipartUpload(file.objectKey!, file.uploadId));
	await runInChunks(
		files.map((file) => file.objectKey!),
		(chunk) => deleteFromBucket(bucket, chunk, { timeoutMs: DELETE_TIMEOUT_MS, onDeleted }),
		500,
	);
}
