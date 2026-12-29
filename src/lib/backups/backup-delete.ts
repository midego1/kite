import { createLogger } from "@/lib/logger.mjs";
import { getStorage } from "@/lib/storage";
import { unusableTargets } from "@/lib/storage/config-utils";
import type { BackupObjectsDeleteMessage } from "./objects-types";
import { nextPage } from "./objects-search";
import { enqueue, type Backup } from "./objects-store";
import { backupIdOfFolder } from "./objects-utils";
import { BACKUP_PREFIX } from "./utils";

const log = createLogger("backups");

/** Until then the row of the backup is surely gone, which the removal of its folders waits for (`stillListed`). */
const DELETE_AFTER_SECONDS = 60;
/** While a store is out of reach or refuses, a delete looks again every hour, for a week at most. */
const DELETE_WAIT_SECONDS = 60 * 60;
const MAX_DELETE_WAITS = 7 * 24;
/** How often it looks again at a backup that is still there; then its delete must have failed. */
const MAX_LISTED_WAITS = 3;

/** Where the exports of one backup are: more than one when a delivery stopped after it wrote its file. */
function backupExportFolder(backupId: string): string {
	return `${BACKUP_PREFIX}/${backupId}/`;
}

/** An id that is not one of Kite's own (from a restored file, say) has no folder that is surely its own. */
async function queueFolderDelete(env: CloudflareEnv, prefix: string | null, delaySeconds?: number): Promise<void> {
	if (prefix && backupIdOfFolder(prefix)) await enqueue(env, { kind: "backup.objects.delete", prefix }, delaySeconds);
}

/**
 * Deletes a backup: its file, its row, and through the queue everything else in its folders. The removal is queued
 * first, so nothing that fails after it leaves files that no backup names; as long as the row is there it removes
 * nothing.
 */
export async function removeBackup(
	env: CloudflareEnv,
	backup: Pick<Backup, "id" | "r2Key" | "objectsPrefix">,
): Promise<void> {
	await queueFolderDelete(env, backupExportFolder(backup.id), DELETE_AFTER_SECONDS);
	await queueFolderDelete(env, backup.objectsPrefix, DELETE_AFTER_SECONDS);
	if (backup.r2Key) await env.BUCKET.delete(backup.r2Key);
	await env.DB.prepare("DELETE FROM backups WHERE id = ?").bind(backup.id).run();
}

async function stillListed(env: CloudflareEnv, backupId: string): Promise<boolean> {
	return !!(await env.DB.prepare("SELECT 1 AS listed FROM backups WHERE id = ?").bind(backupId).first());
}

/** A copy step that was still going when its backup was deleted may have written a file since. */
export async function queueLateFilesDelete(env: CloudflareEnv, backup: Backup): Promise<void> {
	if (!(await stillListed(env, backup.id))) await queueFolderDelete(env, backup.objectsPrefix);
}

/**
 * Empties a folder of a deleted backup, a page at a time, in every store the Backups class may hold it in (the active
 * one, the previous one while a move is pending, and the default), and queues itself until nothing is left. A store
 * that fails or is out of reach does not keep the others from it, and is tried again later.
 */
export async function processFolderDelete(env: CloudflareEnv, message: BackupObjectsDeleteMessage): Promise<void> {
	const { prefix } = message;
	const backupId = backupIdOfFolder(prefix);
	if (!backupId) return;
	const waits = message.tries ?? 0;
	const wait = () => enqueue(env, { ...message, tries: waits + 1 }, DELETE_WAIT_SECONDS);
	if (await stillListed(env, backupId)) {
		if (waits < MAX_LISTED_WAITS) await wait();
		else log.warn("backup.objects_delete_skipped", { prefix });
		return;
	}
	const storage = await getStorage(env);
	let later = !!storage.config.unread || unusableTargets(storage.config, "backups").length > 0;
	let more = false;
	for (const store of storage.deleteTargets("backups")) {
		if (!store.bucket.list) continue;
		try {
			const page = await nextPage(store.bucket, prefix);
			const keys = page.objects.map((object) => object.key);
			if (keys.length) await store.bucket.delete(keys);
			more ||= page.truncated;
		} catch (error) {
			log.warn("backup.objects_delete_failed", { prefix, store: store.id, error });
			later = true;
		}
	}
	if (more) await enqueue(env, message);
	else if (later && waits < MAX_DELETE_WAITS) await wait();
	else if (later) log.error("backup.objects_delete_given_up", { prefix });
}
