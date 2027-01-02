import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { messageAttachments, messages } from "@/db/schema";
import { sha256Hex } from "@/lib/aws/sigv4";
import { newId } from "@/lib/ids";
import { createLogger } from "@/lib/logger.mjs";
import { StorageOutOfReachError } from "@/lib/storage/out-of-reach";
import { withinTime } from "@/lib/storage/time-limit-utils";
import { sanitizeFilename } from "./attachment-name-utils";
import {
	ATTACHMENT_ROW_COLUMNS,
	attachmentObjectInsert,
	deleteUnreferencedObjects,
	findStoredTwin,
	hasOwnObject,
	needsOwnObjects,
	putAttachmentObject,
	readCurrentAttachmentBytes,
} from "./attachment-storage";
import { isAttachmentSharingEnabled } from "./attachment-storage-utils";
import type { AttachmentRow, SharedAttachmentRow } from "./attachment-storage-types";
import type { AttachmentMetadata } from "./attachment-types";
import { rollBackStoredAttachments, storedMetadata } from "./attachments";
import { rememberDeletes } from "./object-deletes";

const log = createLogger("attachments");

/**
 * A file to put on a message and what it is called there: a stored attachment to copy (the caller has checked that the
 * user may read it), how to read its bytes (null when they are gone), or the bytes themselves, with the stored object
 * they were just read from when there is one, which the new row then names.
 */
export type MessageFile = { as: Omit<SharedAttachmentRow, "id" | "messageId"> } & (
	| { source: AttachmentRow }
	| { read(): Promise<ArrayBuffer | null> }
	| { content: ArrayBuffer; readFrom?: { id: string; r2Key: string } }
);

type Statement = { sql: string; params: unknown[] };

/**
 * A message to insert with its files. `rawKey` is an object already written for it; `withoutLost` stores it without the
 * files that are lost, for a caller that tells its writer which ones. `also` gives more rows for the same batch (a
 * send's job). `discard` removes them and the message after a failure, for a message whose id the caller chose: the
 * id may be that of an earlier message, which must stay.
 */
export type NewMessage = {
	insert: { toSQL(): Statement };
	rawKey?: string | null;
	withoutLost?: boolean;
	also?(files: (AttachmentMetadata | null)[]): { toSQL(): Statement }[];
	discard?(): Promise<void>;
};

/** One try at placing the files: `ownObjects` writes every file's bytes again instead of naming a stored object. */
type Run = { userId: string; ownObjects: boolean; ids: string[]; written: string[] };

type PlacedFile = { metadata: AttachmentMetadata; insert: Statement };

async function placeContent(
	env: CloudflareEnv,
	run: Run,
	row: SharedAttachmentRow,
	content: ArrayBuffer,
	sha256?: string,
): Promise<PlacedFile> {
	const r2Key = await putAttachmentObject(env, row, content);
	run.written.push(r2Key);
	const size = content.byteLength;
	return { metadata: storedMetadata(row, size), insert: attachmentObjectInsert(row, { r2Key, size, sha256 }) };
}

const isSharing = (env: CloudflareEnv, run: Run) =>
	!run.ownObjects && isAttachmentSharingEnabled(env.ATTACHMENT_SHARING);

/** A store can hang instead of failing: a copy waits this long for it, then counts it as out of reach. */
const COPY_ANSWER_LIMIT_MS = 10_000;
/** Reading a file is given this much more for its size: a store slower than 100 KB a second is no use. */
const SLOWEST_BYTES_PER_MS = 100;

async function answered<T>(ms: number, run: () => Promise<T>): Promise<T> {
	try {
		return await withinTime(ms, run);
	} catch (error) {
		if ((error as Error).name !== "TimeoutError") throw error;
		throw new StorageOutOfReachError({ cause: error });
	}
}

/**
 * A stored attachment's copy names the same object when that object is there (a HEAD), else one with the same bytes the
 * user already has, else gets an object of its own from the bytes the original still has. Null when it has none.
 */
async function placeCopy(
	env: CloudflareEnv,
	run: Run,
	row: SharedAttachmentRow,
	source: AttachmentRow,
): Promise<PlacedFile | null> {
	const sharing = isSharing(env, run);
	const share = (from: { id: string; r2Key: string }, size: number, sha256?: string): PlacedFile => ({
		metadata: storedMetadata(row, size),
		insert: attachmentObjectInsert(row, { r2Key: from.r2Key, size, sha256, sharedFrom: from.id }),
	});
	if (sharing && (await answered(COPY_ANSWER_LIMIT_MS, () => hasOwnObject(env, source))))
		return share(source, source.size);
	const readLimit = COPY_ANSWER_LIMIT_MS + source.size / SLOWEST_BYTES_PER_MS;
	const content = await answered(readLimit, () => readCurrentAttachmentBytes(env, source));
	if (!content) return null;
	if (run.ownObjects) return placeContent(env, run, row, content);
	const sha256 = await sha256Hex(content);
	const size = content.byteLength;
	const twin = sharing ? await findStoredTwin(env, run.userId, { sha256, size }) : null;
	return twin ? share(twin, size, sha256) : placeContent(env, run, row, content, sha256);
}

/** Writes the files' objects one after another, then the message (when it is new) and all its rows in one batch. */
async function placeFiles(
	env: CloudflareEnv,
	run: Run,
	messageId: string,
	files: readonly MessageFile[],
	message: NewMessage | undefined,
): Promise<{ files: (AttachmentMetadata | null)[]; stored: boolean }> {
	const placed: (PlacedFile | null)[] = [];
	for (const file of files) {
		// Rows stored before names were sanitised keep theirs; the copy gets a clean one.
		const row = { ...file.as, id: newId("att"), messageId, filename: sanitizeFilename(file.as.filename) };
		run.ids.push(row.id);
		if ("source" in file) {
			placed.push(await placeCopy(env, run, row, file.source));
			continue;
		}
		if ("content" in file && file.readFrom && isSharing(env, run)) {
			const { id: sharedFrom, r2Key } = file.readFrom;
			const size = file.content.byteLength;
			placed.push({
				metadata: storedMetadata(row, size),
				insert: attachmentObjectInsert(row, { r2Key, size, sharedFrom }),
			});
			continue;
		}
		const content = "content" in file ? file.content : await file.read();
		placed.push(content && (await placeContent(env, run, row, content)));
	}
	const metadata = placed.map((file) => file && file.metadata);
	const stored = !message || !!message.withoutLost || !placed.includes(null);
	const statements = [
		...(message ? [message.insert.toSQL()] : []),
		...placed.flatMap((file) => (file ? [file.insert] : [])),
		...(message?.also?.(metadata) ?? []).map((row) => row.toSQL()),
	];
	if (stored && statements.length)
		await env.DB.batch(statements.map(({ sql, params }) => env.DB.prepare(sql).bind(...params)));
	return { files: metadata, stored };
}

/**
 * Leaves nothing of a new message that failed. The batch stored all of it or nothing, but its answer can be lost after
 * it was stored, so the row goes first. When that fails too, what may be left is a whole draft with all its files.
 */
async function removeNewMessage(env: CloudflareEnv, messageId: string, message: NewMessage): Promise<void> {
	try {
		if (message.discard) await message.discard();
		else await getDb(env).delete(messages).where(eq(messages.id, messageId));
	} catch (error) {
		log.error("message.rollback_failed", { messageId, error });
	}
}

/**
 * Puts files on a message, in order, answering null for one whose content is no longer in storage. Its objects are
 * written first and its rows inserted together, in one D1 batch (one transaction).
 *
 * With `message`, the message itself is inserted by the same batch, so it can never be seen, opened or sent with only
 * some of its files; when any file is gone (unless `withoutLost`), or anything fails, there is no message and no object
 * is left. Without it the files go on a message that exists, and one that is gone is left out for the caller to report.
 */
export async function attachFiles(
	env: CloudflareEnv,
	target: { messageId: string; userId: string; message?: NewMessage },
	files: readonly MessageFile[],
): Promise<(AttachmentMetadata | null)[]> {
	const { messageId, userId, message } = target;
	const attempt = async (ownObjects: boolean) => {
		const run: Run = { userId, ownObjects, ids: [], written: [] };
		// Never an object another message names, nor one whose references cannot be read.
		const removeObjects = () =>
			deleteUnreferencedObjects(env, { attachmentKeys: run.written, rawKeys: [message?.rawKey ?? null] });
		try {
			const result = await placeFiles(env, run, messageId, files, message);
			if (!result.stored) await removeObjects();
			return result.files;
		} catch (error) {
			// An object could not be named (its last row went meanwhile, or the schema is behind): the batch stored nothing.
			const again = !ownObjects && needsOwnObjects(error);
			if (message && !again) {
				await removeNewMessage(env, messageId, message);
				// A storage that was given up can hang on the delete as well: the queue does that.
				const keys = [...run.written, ...(message.rawKey ? [message.rawKey] : [])];
				if (!(error instanceof StorageOutOfReachError)) await removeObjects();
				else if (keys.length) await rememberDeletes(env, { keys, stores: [] }, error);
			} else await rollBackStoredAttachments(env, run.ids, run.written, error);
			if (again) return null;
			throw error;
		}
	};
	return (await attempt(false)) ?? (await attempt(true))!;
}

/**
 * Inserts a new message of `userId` (a forward draft) with all attachments of another one, in one piece. An 'object' row's object is
 * shared rather than copied (`docs/specs/attachments-once.md` §5.3); deleting either message keeps it while the other
 * still names it. `missing` names the files that are no longer stored, which the forward goes without.
 */
export async function insertWithAttachmentsOf(
	env: CloudflareEnv,
	fromMessageId: string,
	to: { messageId: string; userId: string; insert: NewMessage["insert"]; also?: NewMessage["also"] },
): Promise<{ attachments: AttachmentMetadata[]; missing: string[] }> {
	const rows = await getDb(env)
		.select(ATTACHMENT_ROW_COLUMNS)
		.from(messageAttachments)
		.where(eq(messageAttachments.messageId, fromMessageId));
	const files = rows.map((source) => ({
		source,
		as: {
			filename: source.filename,
			contentType: source.contentType,
			disposition: source.disposition,
			contentId: source.contentId,
		},
	}));
	const { messageId, userId, insert, also } = to;
	const copies = await attachFiles(env, { messageId, userId, message: { insert, also, withoutLost: true } }, files);
	return {
		attachments: copies.filter((copy) => copy !== null),
		missing: rows.filter((_, index) => !copies[index]).map((row) => row.filename),
	};
}
