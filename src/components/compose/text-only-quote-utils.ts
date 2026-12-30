/**
 * The mark on a quote that holds only the text of a message whose HTML could not be read. It stands on the quote's first
 * element, which Kite writes, so nothing in the quoted mail can bring one. A draft keeps it, so that the composer still
 * says so after closing and opening again, and can put the formatting back. It is taken out where the mail leaves Kite.
 *
 * Beside it stands how the quote looked when Kite made it. Another mail app can change the draft, and a quote that is no
 * longer the one Kite made is not replaced.
 */
export type TextOnlyQuote = { kind: "reply" | "forward"; messageId: string };

const TEXT_ONLY_QUOTE_ATTRIBUTE = "data-kite-text-only";
const QUOTE_AS_MADE_ATTRIBUTE = "data-kite-text-only-as";

const FIRST_ELEMENT = /^\s*<div\b[^>]*>/i;
const MARK = new RegExp(` ${TEXT_ONLY_QUOTE_ATTRIBUTE}="(reply|forward)-([\\w-]+)"`, "i");
const AS_MADE = new RegExp(` ${QUOTE_AS_MADE_ATTRIBUTE}="([0-9a-f]+)"`, "i");
const TAG = /<(\/?)([a-z0-9-]+)((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
const ADDRESS = /\s(href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
const BESIDE_BLOCK = / *(<\/?(?:br|hr|div|p|blockquote|pre|ul|ol|li|table|thead|tbody|tr|td|th|h[1-6])>) */gi;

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
	return quotedHtml.replace(FIRST_ELEMENT, (element) => element.replace(MARK, "").replace(AS_MADE, ""));
}

/** Where an element's links and pictures lead, however the address is written. */
function addresses(attributes: string): string {
	return Array.from(attributes.matchAll(ADDRESS), ([, name, double, single, bare]) => {
		const value = (double ?? single ?? bare).replaceAll("&amp;", "&");
		return ` ${name.toLowerCase()}=${value}`;
	}).join("");
}

/**
 * The quote's elements, words and addresses, as a number (FNV-1a). Other attributes and layout are left out: saving a
 * draft adds writing directions, and another program may break and indent the same HTML differently. Words stay apart.
 */
function fingerprint(quotedHtml: string): string {
	const shape = quotedHtml
		.replace(
			TAG,
			(_, closing: string, name: string, attributes: string) => `<${closing}${name}${addresses(attributes)}>`,
		)
		.replace(/&nbsp;|\s+/g, " ")
		// White space beside a line or a block is layout; anywhere else it parts two words.
		.replace(BESIDE_BLOCK, "$1");
	let hash = 0x811c9dc5;
	for (let index = 0; index < shape.length; index += 1) hash = Math.imul(hash ^ shape.charCodeAt(index), 0x01000193);
	return (hash >>> 0).toString(16);
}

/**
 * Notes on a marked quote how it looks now. `html` is the new draft body that holds it, `quotedHtml` the quote as the
 * composer reads it back from there.
 */
export function noteTextOnlyQuoteAsMade(html: string, quotedHtml: string): string {
	return html.replace(MARK, (mark) => `${mark} ${QUOTE_AS_MADE_ATTRIBUTE}="${fingerprint(quotedHtml)}"`);
}

/** Whether the marked quote is another one than Kite made. False for a quote that says nothing about that. */
export function isTextOnlyQuoteChanged(quotedHtml: string | null): boolean {
	const made = AS_MADE.exec(FIRST_ELEMENT.exec(quotedHtml ?? "")?.[0] ?? "")?.[1];
	return !!made && made !== fingerprint(quotedHtml ?? "");
}
