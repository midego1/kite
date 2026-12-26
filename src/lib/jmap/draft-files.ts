import { attachFiles, type NewMessage } from "@/lib/email/message-files";
import { MAX_ATTACHMENT_SIZE, MAX_TOTAL_ATTACHMENT_SIZE } from "@/lib/email/attachment-limits-utils";
import type { AttachmentRow } from "@/lib/email/attachment-storage-types";
import { foundOrGone } from "@/lib/storage/out-of-reach";
import { findReadableAttachments, findReadableMessage, findUpload, readUpload } from "./blobs";
import { fileType } from "./draft-body-utils";
import { decodeBlobId } from "./ids";
import type { DraftContent, DraftFile, JmapContext, JmapSetError } from "./types";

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
		// A sender chose the type of a received file; the client's own was read the same way.
		contentType: file.type ?? fileType(blob.type),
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
	const raw = rawR2Key ? await foundOrGone(ctx.env, rawR2Key, () => ctx.env.BUCKET.head(rawR2Key)) : null;
	if (!rawR2Key || !raw) return NO_COPY;
	return {
		size: raw.size,
		type: "message/rfc822",
		name: `${row.id}.eml`,
		read: async () => (await foundOrGone(ctx.env, rawR2Key, () => ctx.env.BUCKET.get(rawR2Key)))?.arrayBuffer() ?? null,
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
 * The files of a create, or why it is refused, before anything is written or any file is read. A blob the account may
 * not read answers `blobNotFound` as one that does not exist does. Whether an attachment's content is still there is
 * only known when it is stored (`storeDraft`).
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
	return { files };
}

/**
 * Inserts the draft with its files in one piece (`attachFiles`): it exists only once every file is on it. A file whose
 * content went away since it was found, or is no longer stored, refuses the draft, and nothing of it is left.
 */
export async function storeDraft(
	ctx: JmapContext,
	draft: { id: string; insert: NewMessage["insert"] },
	files: ResolvedFile[],
): Promise<{ id: string } | { error: JmapSetError }> {
	const stored = await attachFiles(
		ctx.env,
		{ messageId: draft.id, userId: ctx.auth.userId, message: { insert: draft.insert } },
		// An attachment's object is shared, not read and written again, as the web's forward does.
		files.map(({ blob, as }) => ({ as, ...("source" in blob ? { source: blob.source } : { read: blob.read }) })),
	);
	const missing = new Set(files.filter((_, index) => !stored[index]).map((file) => file.blobId));
	return missing.size ? { error: { type: "blobNotFound", notFound: [...missing] } } : { id: draft.id };
}
