import { missingColumnFromError } from "@/lib/auth/user-lookup-utils";
import { ATTACHMENT_OBJECT_ROWS_SQL } from "@/lib/email/attachment-storage-utils";
import { createLogger } from "@/lib/logger.mjs";
import { getStorage } from "@/lib/storage";
import { isActiveStoreAway } from "@/lib/storage/config-utils";
import type { BackupObjectsDeleteMessage, BackupObjectsEstimate, BackupObjectsMessage } from "./objects-types";
import { backupObjectsPrefix, estimateBackupObjectBytes, initialCopyRun, OBJECTS_DELETE_BATCH } from "./objects-utils";
import { processCopy } from "./objects-copy";
import { processRestore } from "./objects-restore";
import { beforeBodyColumn, BODY_KEY_COLUMN, changed, enqueue, seconds } from "./objects-store";

export { retryBackupObjectsCopy, stopTryingAgain } from "./objects-copy";
export { startBackupObjectsRestore } from "./objects-restore";

const log = createLogger("backups");

/** Messages the size estimate reads to stand for all of them. */
const ESTIMATE_SAMPLE = 500;

type Sample = { size: number; bodyBytes: number; offloaded: number; offloadedBytes: number };
const SAMPLE_BODIES =
	"count(*) AS size, coalesce(sum(length(CAST(coalesce(text_body, '') AS BLOB)) + length(CAST(coalesce(html_body, '') AS BLOB))), 0) AS bodyBytes";

/**
 * About how much a full backup copies, for Admin → Backups. It reads only counts, the attachment sizes and the
 * latest messages as a sample, never every body, and the page asks for it only when it is shown.
 */
export async function estimateBackupObjects(env: CloudflareEnv): Promise<BackupObjectsEstimate> {
	const first = async <T>(sql: string) => (await env.DB.prepare(sql).first<T>()) ?? ({} as T);
	const latest = `FROM messages WHERE raw_r2_key IS NOT NULL ORDER BY rowid DESC LIMIT ${ESTIMATE_SAMPLE}`;
	const messages = await first<{ n: number }>("SELECT count(*) AS n FROM messages WHERE raw_r2_key IS NOT NULL");
	// The files of messages with a raw ride inside it, 'raw' rows included (drafts and forwards have none); only object
	// rows add an object of their own, counted once per key.
	const attachments = await first<{ n: number; bytes: number; rowBytes: number }>(
		`SELECT count(*) AS n, coalesce(sum(size), 0) AS bytes, (SELECT coalesce(sum(a.size), 0) FROM message_attachments a JOIN messages m ON m.id = a.message_id WHERE m.raw_r2_key IS NOT NULL) AS rowBytes FROM (SELECT max(size) AS size FROM message_attachments WHERE ${ATTACHMENT_OBJECT_ROWS_SQL} GROUP BY r2_key)`,
	);
	const sample = await beforeBodyColumn(
		() =>
			first<Sample>(
				`SELECT ${SAMPLE_BODIES}, coalesce(sum(${BODY_KEY_COLUMN} IS NOT NULL), 0) AS offloaded, coalesce(sum(CASE WHEN ${BODY_KEY_COLUMN} IS NOT NULL THEN body_size ELSE 0 END), 0) AS offloadedBytes FROM (SELECT text_body, html_body, ${BODY_KEY_COLUMN}, body_size ${latest})`,
			),
		async () => ({
			...(await first<Sample>(`SELECT ${SAMPLE_BODIES} FROM (SELECT text_body, html_body ${latest})`)),
			offloaded: 0,
			offloadedBytes: 0,
		}),
	);
	return estimateBackupObjectBytes({
		messages: Number(messages.n ?? 0),
		sample: {
			size: Number(sample.size ?? 0),
			bodyBytes: Number(sample.bodyBytes ?? 0),
			offloaded: Number(sample.offloaded ?? 0),
			offloadedBytes: Number(sample.offloadedBytes ?? 0),
		},
		attachments: Number(attachments.n ?? 0),
		attachmentBytes: Number(attachments.bytes ?? 0),
		rawAttachmentBytes: Number(attachments.rowBytes ?? 0),
	});
}

/** The first copy of a backup, before any delivery took it. */
const firstCopyRun = () => initialCopyRun(1, true);

/**
 * Starts copying the mail objects of a backup whose database export finished. Only a `pending` row is taken, so the
 * runner and the five-minute check never both start a copy; false when someone else already did.
 */
export async function startBackupObjectsCopy(env: CloudflareEnv, backupId: string, startedAt: Date): Promise<boolean> {
	const run = firstCopyRun();
	const taken = await changed(
		env,
		`UPDATE backups SET objects_status = 'copying', objects_prefix = ?, objects_count = 0, objects_size = 0,
		 objects_missing = 0, objects_failed = 0, objects_cursor = ?, objects_updated_at = ?
		 WHERE id = ? AND objects_status = 'pending'`,
		backupObjectsPrefix(backupId, startedAt),
		JSON.stringify(run),
		seconds(Date.now()),
		backupId,
	);
	if (taken) await enqueue(env, { kind: "backup.objects.copy", backupId, step: run.step });
	return taken > 0;
}

/**
 * After a start that took nothing. Somebody else may have started the copy, or deleted the backup; but a full backup
 * whose row knows of no mail files would pass for a complete one, so it gets a failed copy, which Retry can start.
 */
export async function markBackupObjectsNotStarted(env: CloudflareEnv, backupId: string): Promise<void> {
	const marked = await changed(
		env,
		"UPDATE backups SET objects_status = 'failed', objects_updated_at = ? WHERE id = ? AND objects_status IS NULL",
		seconds(Date.now()),
		backupId,
	);
	if (marked) log.error("backup.objects_not_started", { backupId });
	else log.info("backup.objects_start_skipped", { backupId });
}

/**
 * After the export: a failure to start the copy fails only the copy, never the database backup. A copy that a delivery
 * took all the same goes on.
 */
export async function markBackupObjectsCopyFailed(env: CloudflareEnv, backupId: string): Promise<void> {
	try {
		await changed(
			env,
			"UPDATE backups SET objects_status = 'failed', objects_updated_at = ? WHERE id = ? AND (objects_status = 'pending' OR (objects_status = 'copying' AND objects_cursor = ?))",
			seconds(Date.now()),
			backupId,
			JSON.stringify(firstCopyRun()),
		);
	} catch (error) {
		// The row stays pending (or copying until its heartbeat runs out); the five-minute check takes it from there.
		log.error("backup.objects_mark_failed_failed", { backupId, error });
	}
}

/** How long a completed backup may stay `pending` before the check assumes its runner died and starts the copy. */
const PENDING_GRACE_MS = 2 * 60 * 1000;

/** Starts the copies of completed full backups whose runner stopped before starting them. */
export async function startPendingBackupObjectsCopies(env: CloudflareEnv, now: Date): Promise<number> {
	let pending: { id: string; startedAt: number | null; createdAt: number }[];
	try {
		pending =
			(
				await env.DB.prepare(
					"SELECT id, started_at AS startedAt, created_at AS createdAt FROM backups WHERE status = 'completed' AND objects_status = 'pending' AND completed_at < ?",
				)
					.bind(seconds(now.getTime() - PENDING_GRACE_MS))
					.all<{ id: string; startedAt: number | null; createdAt: number }>()
			).results ?? [];
	} catch (error) {
		// Before migration 0081 no backup has objects.
		if (missingColumnFromError(error)) return 0;
		throw error;
	}
	let started = 0;
	for (const backup of pending) {
		const startedAt = new Date((backup.startedAt ?? backup.createdAt) * 1000);
		if (await startBackupObjectsCopy(env, backup.id, startedAt)) started++;
	}
	return started;
}

/** While the Backups store is out of reach a delete looks again every hour, for a week at most. */
const DELETE_WAIT_SECONDS = 60 * 60;
const MAX_DELETE_WAITS = 7 * 24;

/**
 * Deletes a backup's object copies a thousand at a time from every store the Backups class may hold them in (the
 * active one, the previous one while a move is pending, and the default), re-queueing itself until none is left. An
 * active store that is out of reach would be left out silently, so the message comes back later instead.
 */
async function processDelete(env: CloudflareEnv, message: BackupObjectsDeleteMessage): Promise<void> {
	const storage = await getStorage(env);
	const waits = message.tries ?? 0;
	if (isActiveStoreAway(storage.config, "backups")) {
		if (waits < MAX_DELETE_WAITS) await enqueue(env, { ...message, tries: waits + 1 }, DELETE_WAIT_SECONDS);
		else log.error("backup.objects_delete_given_up", { prefix: message.prefix });
		return;
	}
	let more = false;
	for (const store of storage.deleteTargets("backups")) {
		if (!store.bucket.list) continue;
		const listed = await store.bucket.list({ prefix: message.prefix, limit: OBJECTS_DELETE_BATCH });
		const keys = listed.objects.map((object) => object.key);
		if (keys.length) await store.bucket.delete(keys);
		more ||= listed.truncated;
	}
	if (more) await enqueue(env, message);
}

/** Queues the removal of a deleted backup's object copies; the backup row itself is already gone. */
export async function queueBackupObjectsDelete(env: CloudflareEnv, prefix: string | null): Promise<void> {
	if (prefix) await enqueue(env, { kind: "backup.objects.delete", prefix });
}

export async function processBackupObjectsMessage(env: CloudflareEnv, message: BackupObjectsMessage): Promise<void> {
	if (message.kind === "backup.objects.copy") await processCopy(env, message);
	else if (message.kind === "backup.objects.restore") await processRestore(env, message);
	else await processDelete(env, message);
}
