import { eq, inArray } from "drizzle-orm";
import { messageAttachments, messages } from "@/db/schema";
import { withoutTextOnlyMarks } from "@/lib/email/text-only-mark-utils";
import { newId } from "@/lib/ids";
import { ATTACHMENT_ROW_COLUMNS, openAttachment } from "@/lib/email/attachment-storage";
import type { AttachmentRow } from "@/lib/email/attachment-storage-types";
import { loadMessageBody } from "@/lib/email/bodies";
import { SCREENING_STATUS } from "@/lib/screener/screener-utils";
import { isHiddenDraft } from "@/lib/messages/draft-privacy-utils";
import { foundOrGone } from "@/lib/storage/out-of-reach";
import { LIMITS } from "./constants";
import { decodeBlobId, uploadBlobId } from "./ids";
import { listAccessibleMailboxIdSet } from "./access";
import type { JmapContext } from "./types";

const UPLOAD_PREFIX = "jmap-uploads";
/** The ids `storeUpload` hands out (`newId("upl")`); anything else, such as a `../` segment, could name a key outside the user's prefix. */
const UPLOAD_ID = /^upl_[\w-]+$/;

function isUploadId(uploadId: string): boolean {
	return UPLOAD_ID.test(uploadId);
}

/** Uploads are namespaced by user, so only the account that stored one can read it. */
function uploadKey(ctx: JmapContext, uploadId: string): string {
	return `${UPLOAD_PREFIX}/${ctx.auth.userId}/${uploadId}`;
}

/** Client uploads live in R2 under the user until a draft claims them. */
export async function storeUpload(ctx: JmapContext, body: ArrayBuffer, type: string, name: string | null) {
	if (body.byteLength > LIMITS.maxSizeUpload) return null;
	const id = newId("upl");
	await ctx.env.BUCKET.put(uploadKey(ctx, id), body, {
		httpMetadata: { contentType: type },
		customMetadata: { userId: ctx.auth.userId, ...(name ? { name } : {}) },
	});
	return { accountId: ctx.accountId, blobId: uploadBlobId(id), type, size: body.byteLength };
}

export async function readUpload(ctx: JmapContext, uploadId: string) {
	if (!isUploadId(uploadId)) return null;
	const key = uploadKey(ctx, uploadId);
	const object = await foundOrGone(ctx.env, key, () => ctx.env.BUCKET.get(key));
	if (!object) return null;
	return {
		content: await object.arrayBuffer(),
		type: object.httpMetadata?.contentType ?? "application/octet-stream",
		name: object.customMetadata?.name ?? null,
	};
}

/** What an upload is, without reading it. */
export async function findUpload(ctx: JmapContext, uploadId: string) {
	if (!isUploadId(uploadId)) return null;
	const key = uploadKey(ctx, uploadId);
	const object = await foundOrGone(ctx.env, key, () => ctx.env.BUCKET.head(key));
	if (!object) return null;
	return {
		size: object.size,
		type: object.httpMetadata?.contentType ?? "application/octet-stream",
		name: object.customMetadata?.name ?? null,
	};
}

/** Drop an upload once a message owns its bytes. */
export async function deleteUpload(ctx: JmapContext, uploadId: string): Promise<void> {
	if (!isUploadId(uploadId)) return;
	await ctx.env.BUCKET.delete(uploadKey(ctx, uploadId));
}

/** Where an imported draft keeps its exact bytes. */
export const rawDraftKey = (messageId: string) => `drafts/${messageId}.eml`;

/**
 * Keep the exact MIME an imported message arrived as, mirroring the `inbound/`
 * copy the mail pipeline stores, so `readBlob` serves the client its own bytes
 * back instead of the rebuilt minimal message.
 */
export async function storeRawDraftMime(ctx: JmapContext, messageId: string, raw: ArrayBuffer): Promise<void> {
	await ctx.env.BUCKET.put(rawDraftKey(messageId), raw, {
		httpMetadata: { contentType: "message/rfc822" },
		customMetadata: { userId: ctx.auth.userId, messageId },
	});
}

/** Held Screener mail stays out of JMAP until its sender is approved. */
function isReadableRow<T extends { mailboxId: string | null; status: string; userId: string }>(
	row: T | undefined,
	accessible: Set<string>,
	userId: string,
): row is T {
	return Boolean(
		row?.mailboxId && accessible.has(row.mailboxId) && row.status !== SCREENING_STATUS && !isHiddenDraft(row, userId),
	);
}

/**
 * The attachments among `ids` on messages the account may read, by id. One it may not read is left out exactly as one
 * that does not exist, so callers cannot tell them apart. At most 90 ids (D1's cap on bound parameters).
 */
export async function findReadableAttachments(ctx: JmapContext, ids: string[]): Promise<Map<string, AttachmentRow>> {
	if (ids.length === 0) return new Map();
	const accessible = await listAccessibleMailboxIdSet(ctx);
	const rows = await ctx.db
		.select({
			attachment: ATTACHMENT_ROW_COLUMNS,
			message: { mailboxId: messages.mailboxId, status: messages.status, userId: messages.userId },
		})
		.from(messageAttachments)
		.innerJoin(messages, eq(messageAttachments.messageId, messages.id))
		.where(inArray(messageAttachments.id, ids));
	const readable = rows.filter((row) => isReadableRow(row.message, accessible, ctx.auth.userId));
	return new Map(readable.map((row) => [row.attachment.id, row.attachment]));
}

/** The message `id` when the account may read it; null otherwise and when it does not exist. */
export async function findReadableMessage(ctx: JmapContext, id: string) {
	const [row] = await ctx.db.select().from(messages).where(eq(messages.id, id)).limit(1);
	return isReadableRow(row, await listAccessibleMailboxIdSet(ctx), ctx.auth.userId) ? row : null;
}

/**
 * Resolve a blob id to bytes the account may read: an attachment on one of
 * its messages, the raw MIME of one of its messages, or its own upload.
 */
export async function readBlob(
	ctx: JmapContext,
	blobId: string,
): Promise<{ body: ReadableStream | ArrayBuffer; type: string; name: string | null; size: number } | null> {
	const decoded = decodeBlobId(blobId);
	if (!decoded) return null;

	if (decoded.kind === "up") {
		const upload = await readUpload(ctx, decoded.id);
		return upload
			? { body: upload.content, type: upload.type, name: upload.name, size: upload.content.byteLength }
			: null;
	}
	if (decoded.kind === "att") {
		const row = (await findReadableAttachments(ctx, [decoded.id])).get(decoded.id);
		const file = row ? await openAttachment(ctx.env, row) : null;
		return row && file ? { body: file.body, type: row.contentType, name: row.filename, size: file.size } : null;
	}
	const row = await findReadableMessage(ctx, decoded.id);
	if (!row) return null;
	const { rawR2Key } = row;
	if (rawR2Key) {
		const object = await foundOrGone(ctx.env, rawR2Key, () => ctx.env.BUCKET.get(rawR2Key));
		if (object) return { body: object.body, type: "message/rfc822", name: `${row.id}.eml`, size: object.size };
	}
	// Outbound and imported mail keeps no raw copy; rebuild a minimal RFC 5322 message.
	// A client keeps what it downloads, so a body that is out of reach fails instead of being left out.
	const { htmlBody, textBody } = await loadMessageBody(ctx.env, row, { strict: true });
	const lines = [
		`From: ${row.fromAddr}`,
		`To: ${row.toAddr}`,
		...(row.ccAddr ? [`Cc: ${row.ccAddr}`] : []),
		`Subject: ${row.subject ?? ""}`,
		`Date: ${row.createdAt.toUTCString()}`,
		...(row.providerMessageId ? [`Message-ID: ${row.providerMessageId}`] : []),
		...(row.inReplyTo ? [`In-Reply-To: <${row.inReplyTo}>`] : []),
		"MIME-Version: 1.0",
		`Content-Type: ${htmlBody ? "text/html" : "text/plain"}; charset=utf-8`,
		"",
		// Downloading a draft takes it out of Kite, without the composer's own mark.
		htmlBody ? withoutTextOnlyMarks(htmlBody) : (textBody ?? ""),
	];
	const bytes = new TextEncoder().encode(lines.join("\r\n"));
	return { body: bytes.buffer as ArrayBuffer, type: "message/rfc822", name: `${row.id}.eml`, size: bytes.byteLength };
}
