import type { InlineAttachmentRef } from "./inline-files-types";

/**
 * The part of a message's attachments that changes its rendered body: what the parts its HTML can name by `cid:` are.
 * Equal lists give equal keys, so a refetched copy of the same attachments keeps the body memoized.
 */
export function inlineAttachmentKey(attachments: InlineAttachmentRef[]): string {
	const inline = attachments.filter((attachment) => attachment.contentId);
	if (!inline.length) return "";
	return JSON.stringify(inline.map(({ id, contentId, type, filename, size }) => [id, contentId, type, filename, size]));
}

/** The inline attachments `inlineAttachmentKey` describes, enough for `createInlineFiles`. */
export function parseInlineAttachmentKey(key: string): InlineAttachmentRef[] {
	if (!key) return [];
	return (JSON.parse(key) as [string, string, string, string, number][]).map(
		([id, contentId, type, filename, size]) => ({ id, contentId, type, filename, size }),
	);
}
