import { readRestoreJob } from "@/lib/backups/restore-job-store";
import { isActiveRestore } from "@/lib/backups/restore-job-utils";
import { ATTACHMENT_OBJECT_ROWS_SQL } from "@/lib/email/attachment-storage-utils";
import { messageIdFromHtmlBodyObjectKey } from "@/lib/email/bodies-utils";
import {
	deleteObjectsMessages,
	MAIL_FILES_LEFT_ACTION,
	type DeleteObjectsMessage,
} from "@/lib/email/object-deletes-utils";
import { nextRoundDelaySeconds } from "@/lib/email/queue-wait-utils";
import { createLogger } from "@/lib/logger.mjs";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { beforeBodyColumn } from "@/lib/storage/body-column";
import { DELETE_TIMEOUT_MS, deleteAgain, deleteFromEveryStore, type LeftBehind } from "@/lib/storage/delete-objects";
import { RAW_ENV, type Proxied } from "@/lib/storage/index";

const log = createLogger("attachments");

/** How long a store may stay away before Kite stops trying and says which files it may still hold. As long as Drive. */
const DELETE_WAIT_LIMIT_MS = 14 * 24 * 60 * 60_000;

/**
 * Deletes objects of mail that is already gone from the database. What a store does not delete now goes on the queue
 * and is deleted when the store answers again (`runDeleteObjectsMessage`). Never throws: the mail is gone and the
 * request has done its work. When everything answers it costs what `env.BUCKET.delete` costs.
 */
export async function deleteObjectsOrLater(env: CloudflareEnv, keys: string[]): Promise<void> {
	if (!keys.length) return;
	let left: LeftBehind = { keys, stores: [] };
	let error: unknown;
	try {
		if ((env as Proxied)[RAW_ENV]) {
			const result = await deleteFromEveryStore(env, keys, DELETE_TIMEOUT_MS);
			left = result.left;
			error = result.failure?.error;
		} else {
			await env.BUCKET.delete(keys);
			left = { keys: [], stores: [] };
		}
	} catch (failure) {
		error = failure;
	}
	if (left.keys.length) await rememberDeletes(env, left, error);
}

/** Puts files of deleted mail on the queue; when that fails too, they are written down at once. Never throws. */
export async function rememberDeletes(env: CloudflareEnv, left: LeftBehind, error?: unknown): Promise<void> {
	log.warn("attachment.delete_waiting", { count: left.keys.length, stores: left.stores, error });
	for (const message of deleteObjectsMessages(left, Date.now())) {
		try {
			await env.OUTBOUND_QUEUE.send(message, { delaySeconds: nextRoundDelaySeconds(0) });
		} catch (refused) {
			await recordLeft(env, message, refused);
		}
	}
}

/** Whether the row naming what stays behind was written. */
async function recordLeft(env: CloudflareEnv, left: LeftBehind, error?: unknown): Promise<boolean> {
	log.error("attachment.objects_orphaned", { keys: left.keys, stores: left.stores, error });
	try {
		const metadata = {
			...(left.stores.length ? { storeId: left.stores.join(", ") } : {}),
			files: left.keys.length,
			objects: left.keys,
		};
		await createAuditLog(env, { action: MAIL_FILES_LEFT_ACTION, metadata });
		return true;
	} catch (failure) {
		log.error("attachment.objects_orphaned_unrecorded", { error: failure });
		return false;
	}
}

/**
 * The keys a row names, so they are not deleted: a restore can bring back a mail whose files were still waiting. The
 * same rows as `stillReferenced` of the cold storage scan, for all keys at once.
 */
async function namedKeys(env: CloudflareEnv, keys: string[]): Promise<Set<string>> {
	const list = JSON.stringify(keys);
	const named = async (sql: string, value = list) =>
		((await env.DB.prepare(sql).bind(value).all<{ key: string }>()).results ?? []).map((row) => row.key);
	const bodyIds = keys.flatMap((key) => messageIdFromHtmlBodyObjectKey(key) ?? []);
	const found = [
		await named(
			`SELECT DISTINCT r2_key AS key FROM message_attachments WHERE ${ATTACHMENT_OBJECT_ROWS_SQL}
				AND r2_key IN (SELECT value FROM json_each(?))`,
		),
		await named("SELECT DISTINCT raw_r2_key AS key FROM messages WHERE raw_r2_key IN (SELECT value FROM json_each(?))"),
		await named(
			`SELECT waiting.value AS key FROM json_each(?) AS waiting WHERE EXISTS (
				SELECT 1 FROM outbound_jobs WHERE status IN ('queued', 'sending') AND instr(payload, waiting.value) > 0)`,
		),
		bodyIds.length
			? await beforeBodyColumn(
					() =>
						named(
							`SELECT html_body_key AS key FROM messages
								WHERE id IN (SELECT value FROM json_each(?)) AND html_body_key IS NOT NULL`,
							JSON.stringify(bodyIds),
						),
					[],
				)
			: [],
	];
	return new Set(found.flat());
}

/**
 * Whether the rows cannot be trusted to say what is in use: a restore empties the tables before it fills them again,
 * and one that stopped half way leaves them so until it is recovered.
 */
async function restoreIsUnderWay(env: CloudflareEnv): Promise<boolean> {
	const stored = await readRestoreJob(env.BUCKET);
	return !!stored && (isActiveRestore(stored.job) || stored.job.needsRecovery);
}

type Round = { left: LeftBehind; lost: LeftBehind; error?: unknown };

async function tryAgain(env: CloudflareEnv, { keys, stores }: DeleteObjectsMessage): Promise<Round> {
	const lost = { keys: [], stores: [] };
	try {
		if (await restoreIsUnderWay(env)) return { left: { keys, stores }, lost };
		const named = await namedKeys(env, keys);
		// Asked again, because a restore may have started while the rows were read.
		if (await restoreIsUnderWay(env)) return { left: { keys, stores }, lost };
		const unused = keys.filter((key) => !named.has(key));
		return unused.length ? await deleteAgain(env, { keys: unused, stores }) : { left: lost, lost };
	} catch (error) {
		return { left: { keys, stores }, lost, error };
	}
}

/**
 * The queue's consumer, on both runtimes. Deletes what the stores that failed before still hold, except what a row
 * names again, and queues the rest for a later round (`nextRoundDelaySeconds`). It ends when nothing is left, when the
 * store was removed from Kite, or after `DELETE_WAIT_LIMIT_MS`; in the last two cases an audit row names the files.
 *
 * `final` says the queue will not try this delivery again.
 */
export async function runDeleteObjectsMessage(
	env: CloudflareEnv,
	message: DeleteObjectsMessage,
	{ final }: { final: boolean },
): Promise<void> {
	const { left, lost, error } = await tryAgain(env, message);
	const waited = Date.now() - message.since;
	// Given up only once that is written down; otherwise one more round follows.
	const waiting: LeftBehind[] = [];
	if (lost.keys.length && !(await recordLeft(env, lost, error))) waiting.push(lost);
	if (left.keys.length && !(waited >= DELETE_WAIT_LIMIT_MS && (await recordLeft(env, left, error)))) waiting.push(left);
	const delaySeconds = nextRoundDelaySeconds(waited);
	for (const rest of waiting) {
		try {
			await env.OUTBOUND_QUEUE.send({ ...message, ...rest }, { delaySeconds });
		} catch (refused) {
			if (!final) throw refused;
			await recordLeft(env, rest, refused);
		}
	}
	if (waiting.length) log.warn("attachment.delete_waiting", { count: left.keys.length, delaySeconds, error });
}
