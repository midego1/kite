import { copyAttachments, storeMessageAttachments } from "@/lib/email/attachments";
import { MAX_ATTACHMENT_SIZE, MAX_TOTAL_ATTACHMENT_SIZE } from "@/lib/email/attachment-limits-utils";
import { isAttachmentStored } from "@/lib/email/attachment-storage";
import type { AttachmentRow } from "@/lib/email/attachment-storage-types";
import { deleteMessageWithObjects } from "@/lib/email/message-cleanup";
import { createLogger } from "@/lib/logger.mjs";
import { findReadableAttachments, findReadableMessage, findUpload, readUpload } from "./blobs";
import { hasControlCharacter } from "./draft-body-utils";
import { decodeBlobId } from "./ids";
import type { DraftContent, DraftFile, JmapContext, JmapSetError } from "./types";

const log = createLogger("jmap");

/**
 * The files of an `Email/set` create (RFC 8620 §6: a create may name any blob of the account): an upload, an attachment
 * of a message the account may read (forwarding), or such a message itself. Which blobs those are is decided by the
 * checks a download goes through (`blobs.ts`).
 */

/** A blob the account may read: its size and own names, and either the attachment row to copy or how to read it. */
type Blob = { size: number; type: string; name: string | null } & (
	{ source: AttachmentRow } | { read(): Promise<ArrayBuffer | null> }
);

/** A message Kite keeps no exact copy of. */
const NO_COPY = "no-copy";

/** A file ready to be stored: what the client called it, else what the blob is called. */
type ResolvedFile = { blob: Blob; blobId: string; as: ReturnType<typeof namesFor> };

function namesFor(file: DraftFile, blob: Blob) {
	return {
		filename: file.name ?? blob.name ?? "attachment",
		// A sender chose the type of a received file; the client's own was checked when the create was read.
		contentType: file.type ?? (hasControlCharacter(blob.type) ? "application/octet-stream" : blob.type),
		disposition: file.disposition === "inline" ? ("inline" as const) : ("attachment" as const),
		contentId: file.cid ?? null,
	};
}

async function uploadBlob(ctx: JmapContext, id: string): Promise<Blob | null> {
	const upload = await findUpload(ctx, id);
	return upload && { ...upload, read: async () => (await readUpload(ctx, id))?.content ?? null };
}

/**
 * A whole message as `message/rfc822`, only from the exact bytes Kite keeps (received, synced and imported mail). For
 * other mail a download is rebuilt without its files, and those must not go missing from a forward unseen.
 */
async function messageBlob(ctx: JmapContext, id: string): Promise<Blob | typeof NO_COPY | null> {
	const row = await findReadableMessage(ctx, id);
	if (!row) return null;
	const { rawR2Key } = row;
	const raw = rawR2Key ? await ctx.env.BUCKET.head(rawR2Key) : null;
	if (!rawR2Key || !raw) return NO_COPY;
	return {
		size: raw.size,
		type: "message/rfc822",
		name: `${row.id}.eml`,
		read: async () => (await ctx.env.BUCKET.get(rawR2Key))?.arrayBuffer() ?? null,
	};
}

function attachmentBlob(source: AttachmentRow | undefined): Blob | null {
	return source ? { size: source.size, type: source.contentType, name: source.filename, source } : null;
}

/** Every blob the files name, by blob id, from rows and object metadata alone. */
async function findBlobs(ctx: JmapContext, blobIds: string[]) {
	const decoded = blobIds.map((blobId) => ({ blobId, ref: decodeBlobId(blobId) }));
	const attachments = await findReadableAttachments(
		ctx,
		decoded.flatMap(({ ref }) => (ref?.kind === "att" ? [ref.id] : [])),
	);
	const found = new Map<string, Blob | typeof NO_COPY>();
	for (const { blobId, ref } of decoded) {
		let blob: Blob | typeof NO_COPY | null = null;
		if (ref?.kind === "att") blob = attachmentBlob(attachments.get(ref.id));
		else if (ref?.kind === "up") blob = await uploadBlob(ctx, ref.id);
		else if (ref) blob = await messageBlob(ctx, ref.id);
		if (blob) found.set(blobId, blob);
	}
	return found;
}

function sizeProblem(files: ResolvedFile[]): string | null {
	const large = files.find((file) => file.blob.size > MAX_ATTACHMENT_SIZE);
	if (large) return `${large.as.filename} exceeds the 25 MB attachment limit`;
	const total = files.reduce((sum, file) => sum + file.blob.size, 0);
	return total > MAX_TOTAL_ATTACHMENT_SIZE ? "Attachments exceed the 25 MB total limit" : null;
}

/**
 * The files with their attachments as they are stored now, or the blob ids whose content is gone, which a download
 * answers 404 for. The check may repair a row, which changes where its content is, so the rows are read again after it.
 */
async function storedFiles(ctx: JmapContext, files: ResolvedFile[]) {
	const sources = new Map(files.flatMap(({ blob }) => ("source" in blob ? [[blob.source.id, blob.source]] : [])));
	const stored: string[] = [];
	for (const [id, source] of sources) if (await isAttachmentStored(ctx.env, source)) stored.push(id);
	const rows = await findReadableAttachments(ctx, stored);
	const missing = new Set<string>();
	const current = files.map((file) => {
		if (!("source" in file.blob)) return file;
		const blob = attachmentBlob(rows.get(file.blob.source.id));
		if (!blob) missing.add(file.blobId);
		return blob ? { ...file, blob } : file;
	});
	return { files: current, missing: [...missing] };
}

/**
 * The files of a create, or why it is refused, before anything is written or any file is read. A blob the account may
 * not read answers `blobNotFound` as one that does not exist does. Sizes come before the check that the content is
 * still there, because that check may repair a file from its whole message.
 */
export async function resolveDraftFiles(
	ctx: JmapContext,
	content: DraftContent,
): Promise<{ files: ResolvedFile[] } | { error: JmapSetError }> {
	const blobIds = [...new Set(content.files.map((file) => file.blobId))];
	const found = await findBlobs(ctx, blobIds);
	const notFound = blobIds.filter((blobId) => !found.has(blobId));
	if (notFound.length) return { error: { type: "blobNotFound", notFound } };
	const files: ResolvedFile[] = [];
	for (const file of content.files) {
		const blob = found.get(file.blobId)!;
		if (blob === NO_COPY)
			return {
				error: {
					type: "invalidProperties",
					properties: [content.structured ? "bodyStructure" : "attachments"],
					description: "Kite keeps no complete copy of that message, so it cannot be attached whole",
				},
			};
		files.push({ blob, blobId: file.blobId, as: namesFor(file, blob) });
	}
	const tooLarge = sizeProblem(files);
	if (tooLarge) return { error: { type: "tooLarge", description: tooLarge } };
	const { files: stored, missing } = await storedFiles(ctx, files);
	return missing.length ? { error: { type: "blobNotFound", notFound: missing } } : { files: stored };
}

/** Stores one file on the draft; false when its content went away since it was found. */
async function storeFile(ctx: JmapContext, messageId: string, { blob, as }: ResolvedFile): Promise<boolean> {
	if ("source" in blob) {
		// An attachment's object is shared, not read and written again, as the web's forward does.
		const [copy] = await copyAttachments(ctx.env, messageId, [{ source: blob.source, as }]);
		return !!copy;
	}
	const content = await blob.read();
	if (!content) return false;
	const { contentType, ...names } = as;
	await storeMessageAttachments(ctx.env, messageId, [{ ...names, type: contentType, content }]);
	return true;
}

/** Puts the files on the new draft in order, one in memory at a time. When one fails the draft goes with them. */
export async function storeDraftFiles(
	ctx: JmapContext,
	messageId: string,
	files: ResolvedFile[],
): Promise<JmapSetError | null> {
	let error: JmapSetError | null = null;
	try {
		for (const file of files) {
			if (await storeFile(ctx, messageId, file)) continue;
			error = { type: "blobNotFound", notFound: [file.blobId] };
			break;
		}
	} catch (cause) {
		log.error("jmap.draft_files_failed", { messageId, error: cause });
		error = { type: "serverFail", description: "The files could not be stored" };
	}
	if (error) await deleteMessageWithObjects(ctx.env, ctx.db, messageId, null);
	return error;
}
