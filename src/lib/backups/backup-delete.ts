import { createLogger } from "@/lib/logger.mjs";
import { getStorage } from "@/lib/storage";
import { unusableTargets } from "@/lib/storage/config-utils";
import type { BackupObjectsDeleteMessage } from "./objects-types";
import { nextPage } from "./objects-search";
import { enqueue, type Backup } from "./objects-store";
import { backupIdOfFolder } from "./objects-utils";
import { restoreIsUnderWay } from "./restore-job-store";
import { BACKUP_PREFIX } from "./utils";

const log = createLogger("backups");

/** Until then the row of the backup is surely gone, which the removal of its folders waits for (`rowOf`). */
const DELETE_AFTER_SECONDS = 60;
/**
 * When a delete looks a second time, for what a copy or an export that was still going wrote after the first. Cloudflare
 * stops a consumer after 15 minutes; nothing stops one on Node, so this is the longest delay its queue takes.
 */
const DELETE_LATE_FILES_AFTER_SECONDS = 12 * 60 * 60;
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
async function queueFolderDelete(env: CloudflareEnv, prefix: string | null): Promise<void> {
	if (!prefix || !backupIdOfFolder(prefix)) return;
	for (const delaySeconds of [DELETE_AFTER_SECONDS, DELETE_LATE_FILES_AFTER_SECONDS])
		await enqueue(env, { kind: "backup.objects.delete", prefix }, delaySeconds);
}

/**
 * Deletes a backup: its file, its row, and through the queue everything else in its folders. The removal is queued
 * first, so nothing that fails after it leaves files that no backup names; as long as the row is there it removes
 * nothing. Only this queues it: a row that is not there does not show that its backup was deleted.
 *
 * While the database is restored the file is left to the queue too, since the restore, or its rollback, may bring the
 * row back; and the rollback needs the file of its own safety backup.
 */
export async function removeBackup(
	env: CloudflareEnv,
	backup: Pick<Backup, "id" | "r2Key" | "objectsPrefix">,
): Promise<void> {
	const exports = backupExportFolder(backup.id);
	await queueFolderDelete(env, exports);
	await queueFolderDelete(env, backup.objectsPrefix);
	const { r2Key } = backup;
	const queued = !!backupIdOfFolder(exports) && !!r2Key?.startsWith(exports);
	if (r2Key && !(queued && (await restoreIsUnderWay(env)))) await env.BUCKET.delete(r2Key);
	await env.DB.prepare("DELETE FROM backups WHERE id = ?").bind(backup.id).run();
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
 * restored, or has to be recovered, it removes nothing and comes back, however long that takes.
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
	if (row === "listed") {
		if (waits < MAX_LISTED_WAITS) await wait();
		else log.warn("backup.objects_delete_skipped", { prefix });
		return;
	}
	const { more, later } = row === null ? { more: false, later: true } : await deletePage(env, prefix, backupId);
	if (more) await enqueue(env, message);
	else if (later && waits < MAX_DELETE_WAITS) await wait();
	else if (later) log.error("backup.objects_delete_given_up", { prefix });
}
