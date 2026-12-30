/**
 * The mark on a quote that holds only the text of a message whose HTML could not be read. It stands on the quote's first
 * element, which Kite writes, so nothing in the quoted mail can bring one. A draft keeps it, so that the composer still
 * says so after closing and opening again, and can put the formatting back; the composer takes it out of what it sends.
 */
export type TextOnlyQuote = { kind: "reply" | "forward"; messageId: string };

const TEXT_ONLY_QUOTE_ATTRIBUTE = "data-kite-text-only";

const FIRST_ELEMENT = /^\s*<div\b[^>]*>/i;
const MARK = new RegExp(` ${TEXT_ONLY_QUOTE_ATTRIBUTE}="(reply|forward)-([\\w-]+)"`, "i");

// A dash and no colon: with one the value reads as an address of an unknown kind, and the sanitizer drops it.
/** The attribute, with its leading space, for the first element of the quote; nothing for a quote that is whole. */
export function textOnlyQuoteMark(mark: TextOnlyQuote | null): string {
	return mark ? ` ${TEXT_ONLY_QUOTE_ATTRIBUTE}="${mark.kind}-${mark.messageId}"` : "";
}

export function readTextOnlyQuote(quotedHtml: string | null): TextOnlyQuote | null {
	const [, kind, messageId] = MARK.exec(FIRST_ELEMENT.exec(quotedHtml ?? "")?.[0] ?? "") ?? [];
	return messageId ? { kind: kind as TextOnlyQuote["kind"], messageId } : null;
}

export function withoutTextOnlyMark(quotedHtml: string): string {
	return quotedHtml.replace(FIRST_ELEMENT, (element) => element.replace(MARK, ""));
}
