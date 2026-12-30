import { missingColumnFromError } from "@/lib/auth/user-lookup-utils";
import { ATTACHMENT_OBJECT_ROWS_SQL } from "@/lib/email/attachment-storage-utils";
import { createLogger } from "@/lib/logger.mjs";
import { isNodeRuntime } from "@/lib/runtime";
import type { BackupObjectsEstimate, BackupObjectsMessage } from "./objects-types";
import { backupObjectsPrefix, estimateBackupObjectBytes, initialCopyRun } from "./objects-utils";
import { processFolderDelete } from "./backup-delete";
import { processCopy } from "./objects-copy";
import { processRestore } from "./objects-restore";
import { runWatched } from "./objects-watch";
import { enqueue, enqueueAgain, enqueueNext } from "./objects-queue";
import { beforeBodyColumn, BODY_KEY_COLUMN, changed, seconds } from "./objects-store";

export { retryBackupObjectsCopy, stopTryingAgain } from "./objects-copy";
export { clearRestoreTests, startBackupObjectsRestore } from "./objects-restore";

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

/**
 * One step of a copy, a restore or a removal. On a self-hosted server a step goes on for as long as it gets anywhere;
 * one in which nothing moves for longer than its lease goes back on the queue, and this delivery ends without it: a file
 * that never answers would else keep its place in the queue, which outgoing mail shares, and nobody would take the step
 * over. Cloudflare ends a delivery itself, so there it has all the time the platform gives.
 *
 * `final` says that the queue will not deliver this message again. The step then gets another one first: a file that
 * stops every worker uses up a whole message before it is given up.
 */
export async function processBackupObjectsMessage(
	env: CloudflareEnv,
	message: BackupObjectsMessage,
	{ final }: { final: boolean } = { final: false },
): Promise<void> {
	if (message.kind === "backup.objects.delete") return processFolderDelete(env, message);
	if (final) await enqueueNext(env, message);
	const work = async () => {
		if (message.kind === "backup.objects.copy") await processCopy(env, message);
		else await processRestore(env, message);
	};
	if (!isNodeRuntime(env)) return work();
	const { kind, backupId, step } = message;
	const failedLate = (error: unknown) => log.warn("backup.objects_late_step_failed", { backupId, kind, step, error });
	if (!(await runWatched(env, work, failedLate))) return;
	log.warn("backup.objects_step_late", { backupId, kind, step });
	await enqueueAgain(env, message);
}
