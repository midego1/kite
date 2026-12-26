/**
 * A message's files as its body uses them: which address a `cid:` reference becomes, which files the body really
 * shows, and so which ones the attachment list may leave out. Attachment addresses are built from Kite's own ids
 * only; a Content-ID is nothing but a key to look one up with.
 */
import { getAttachmentUrl } from "@/app/(dashboard)/inbox/[messageId]/utils";
import { assessAttachmentRisk } from "@/lib/email/attachment-risk";
import { cidUrlIds } from "@/lib/email/cid-url-utils";
import type { InlineAttachmentRef, InlineFile, InlineFiles, ListedAttachment } from "./inline-files-types";

/** Image types every supported browser draws. */
const PICTURE_TYPES =
	/^image\/(?:png|x-png|jpe?g|pjpeg|gif|webp|avif|bmp|x-ms-bmp|svg\+xml|x-icon|vnd\.microsoft\.icon|apng)$/;

/** Types that say nothing about the file; a browser goes by the bytes, so the name is what tells. */
const UNSAID_TYPES = new Set(["", "application/octet-stream"]);
const PICTURE_NAMES = /\.(?:png|jpe?g|gif|webp)$/i;

/**
 * Whether an `<img>` can show the file at all: it has bytes, it is a picture by its type (or by its name, where the
 * type says nothing), and its name is not one the download route answers with a warning instead.
 */
function canBeDrawn({ type, filename, size }: InlineAttachmentRef): boolean {
	const essence = type.split(";", 1)[0].trim().toLowerCase();
	const picture = UNSAID_TYPES.has(essence) ? PICTURE_NAMES.test(filename) : PICTURE_TYPES.test(essence);
	return picture && size > 0 && assessAttachmentRisk({ filename, type }).level === "ok";
}

/** The message's files by the Content-IDs a reference can name; where two share one, the first has it. */
export function createInlineFiles(messageId: string, attachments: readonly InlineAttachmentRef[]): InlineFiles {
	const byContentId = new Map<string, InlineFile>();
	for (const attachment of attachments) {
		if (!attachment.contentId) continue;
		const file = {
			id: attachment.id,
			url: getAttachmentUrl(messageId, attachment.id),
			drawable: canBeDrawn(attachment),
		};
		const contentId = attachment.contentId.replace(/^<|>$/g, "");
		// A URL is read without the spaces around it, so an id with them is also known without.
		for (const key of [contentId, contentId.trim()]) if (!byContentId.has(key)) byContentId.set(key, file);
	}
	// The reference is matched whole: as written first, then percent-decoded.
	const find = (url: string) => {
		if (!byContentId.size) return undefined;
		for (const id of cidUrlIds(url)) {
			const file = byContentId.get(id) ?? byContentId.get(id.trim());
			if (file) return file;
		}
		return undefined;
	};
	return { find, shown: new Set() };
}

/**
 * The files to list: every attachment, and every inline file the body does not show. `shown` holds what the sanitizer
 * saw drawn. Without it (a message whose body is not prepared, as a folded card) a file that could be drawn counts as
 * shown, and one that cannot be is listed.
 */
export function listedAttachments<T extends ListedAttachment>(
	attachments: readonly T[],
	shown: ReadonlySet<string> | null,
	hasHtmlBody = true,
): T[] {
	return attachments.filter((attachment) => {
		if (attachment.disposition === "attachment") return true;
		if (shown) return !shown.has(attachment.id);
		return !hasHtmlBody || !attachment.contentId || !canBeDrawn(attachment);
	});
}
