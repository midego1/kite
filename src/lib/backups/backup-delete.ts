import { createLogger } from "@/lib/logger.mjs";
import { getStorage } from "@/lib/storage";
import { unusableTargets } from "@/lib/storage/config-utils";
import type { BackupObjectsDeleteMessage } from "./objects-types";
import { nextPage } from "./objects-search";
import { enqueue } from "./objects-queue";
import type { Backup } from "./objects-store";
import { backupIdOfFolder } from "./objects-utils";
import { databaseState, restoreIsUnderWay } from "./restore-job-store";
import type { DatabaseState } from "./restore-job-types";
import { isSameDatabase } from "./restore-job-utils";
import { BACKUP_PREFIX } from "./utils";

const log = createLogger("backups");

/** Until then the row of the backup is surely gone, which the removal of its folders waits for (`rowOf`). */
const DELETE_AFTER_SECONDS = 60;
/**
 * When a removal that emptied a folder looks a second time, for what a copy or an export that was still going wrote
 * after it. Cloudflare stops a consumer after 15 minutes; nothing stops one on Node, so this leaves it half a day.
 */
const DELETE_LATE_FILES_AFTER_SECONDS = 12 * 60 * 60;
/** While a store is out of reach or refuses, a delete looks again every hour, for a week at most. */
const DELETE_WAIT_SECONDS = 60 * 60;
const MAX_DELETE_WAITS = 7 * 24;

/** Where the exports of one backup are: more than one when a delivery stopped after it wrote its file. */
function backupExportFolder(backupId: string): string {
	return `${BACKUP_PREFIX}/${backupId}/`;
}

/** An id that is not one of Kite's own (from a restored file, say) has no folder that is surely its own. */
async function queueFolderDelete(env: CloudflareEnv, prefix: string | null): Promise<void> {
	if (!prefix || !backupIdOfFolder(prefix)) return;
	await enqueue(env, { kind: "backup.objects.delete", prefix }, DELETE_AFTER_SECONDS);
}

/** A backup is still being made, copied or restored, so it cannot be deleted yet. */
export class BackupBusyError extends Error {}

async function assertNotNeeded(env: CloudflareEnv, backupId: string): Promise<DatabaseState> {
	const database = await databaseState(env);
	const { state, needs } = database;
	if (!needs.includes(backupId)) return database;
	throw new BackupBusyError(
		state === "half"
			? "This backup holds the data from before a restore that did not finish. Restore the previous data from the admin overview first."
			: "A restore of the database uses this backup. Wait for it to finish.",
	);
}

/**
 * Deletes a backup: through the queue everything in its folders, then its row and its file. The removal is queued
 * first, so nothing that fails after it leaves files that no backup names, and the row goes before the file, so no
 * backup is ever listed without it; as long as the row is there the removal does nothing. Only this queues it: a row
 * that is not there does not show that its backup was deleted.
 *
 * The backups a restore of the database still needs cannot be deleted. While one runs, the file of another is left to
 * the queue too: a restore that an older release began may bring its row back.
 */
export async function removeBackup(
	env: CloudflareEnv,
	backup: Pick<Backup, "id" | "r2Key" | "objectsPrefix">,
): Promise<void> {
	await assertNotNeeded(env, backup.id);
	const exports = backupExportFolder(backup.id);
	await queueFolderDelete(env, exports);
	await queueFolderDelete(env, backup.objectsPrefix);
	// A restore of it may have started since; the removal then finds the row and stops.
	const before = await assertNotNeeded(env, backup.id);
	const { r2Key } = backup;
	const queued = !!backupIdOfFolder(exports) && !!r2Key?.startsWith(exports);
	// Nothing else would ever remove a file outside its own folder.
	if (r2Key && !queued) await env.BUCKET.delete(r2Key);
	await env.DB.prepare("DELETE FROM backups WHERE id = ?").bind(backup.id).run();
	// A restore that ran meanwhile may have written the row back, or read it before it went.
	if (r2Key && queued && before.state === "whole" && isSameDatabase(before, await databaseState(env)))
		await env.BUCKET.delete(r2Key).catch((error: unknown) =>
			log.warn("backup.file_delete_postponed", { backupId: backup.id, error }),
		);
}

/**
 * What the rows say of a backup whose folder is to go. "unknown" while a restore has the table empty or half full; that
 * is asked before and after the row is read, because a restore may end or start in between.
 */
async function rowOf(env: CloudflareEnv, backupId: string): Promise<"listed" | "gone" | "unknown"> {
	if (await restoreIsUnderWay(env)) return "unknown";
	const row = await env.DB.prepare("SELECT 1 AS listed FROM backups WHERE id = ?").bind(backupId).first();
	if (await restoreIsUnderWay(env)) return "unknown";
	return row ? "listed" : "gone";
}

/** Deletes one page of the folder from every store, asking before each whether the backup is still gone. */
async function deletePage(env: CloudflareEnv, prefix: string, backupId: string) {
	const storage = await getStorage(env);
	let later = !!storage.config.unread || unusableTargets(storage.config, "backups").length > 0;
	let more = false;
	for (const store of storage.deleteTargets("backups")) {
		if (!store.bucket.list) continue;
		try {
			const page = await nextPage(store.bucket, prefix);
			const keys = page.objects.map((object) => object.key);
			if (keys.length) {
				if ((await rowOf(env, backupId)) !== "gone") return { more: true, later };
				await store.bucket.delete(keys);
			}
			more ||= page.truncated;
		} catch (error) {
			log.warn("backup.objects_delete_failed", { prefix, store: store.id, error });
			later = true;
		}
	}
	return { more, later };
}

/**
 * Empties a folder of a deleted backup, a page at a time, in every store the Backups class may hold it in (the active
 * one, the previous one while a move is pending, and the default), and queues itself until nothing is left. A store
 * that fails or is out of reach does not keep the others from it, and is tried again later. While the database is
 * restored, or has to be recovered, it removes nothing and comes back, however long that takes. Once the folder is
 * empty it looks one more time, half a day later (`late`).
 */
export async function processFolderDelete(env: CloudflareEnv, message: BackupObjectsDeleteMessage): Promise<void> {
	const { prefix } = message;
	const backupId = backupIdOfFolder(prefix);
	if (!backupId) return;
	const waits = message.tries ?? 0;
	const wait = () => enqueue(env, { ...message, tries: waits + 1 }, DELETE_WAIT_SECONDS);
	const row = await rowOf(env, backupId).catch((error: unknown) => {
		log.warn("backup.objects_delete_failed", { prefix, error });
		return null;
	});
	if (row === "unknown") return enqueue(env, message, DELETE_WAIT_SECONDS);
	// Its delete failed. Waiting for the row to go would remove the files of a backup that is only off the list for now.
	if (row === "listed") return log.warn("backup.objects_delete_skipped", { prefix });
	const { more, later } = row === null ? { more: false, later: true } : await deletePage(env, prefix, backupId);
	if (more) await enqueue(env, message);
	else if (later && waits < MAX_DELETE_WAITS) await wait();
	else if (later) log.error("backup.objects_delete_given_up", { prefix });
	else if (!message.late)
		await enqueue(env, { kind: message.kind, prefix, late: true }, DELETE_LATE_FILES_AFTER_SECONDS);
}
