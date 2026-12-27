/**
 * What the files of a draft are in the mail that goes out, decided by the HTML that is sent: a file an `<img>` of its
 * text names is inline, with that Content-ID; every other file is an ordinary attachment. Whether a style hides the
 * picture is not judged here (that takes a DOM): the composer lists such a file, so the sender still sees it.
 */
import { Tokenizer, type TokenizerCallbacks } from "htmlparser2";
import type { AttachmentContent } from "./attachment-types";
import { cidUrlIds } from "./cid-url-utils";

/** One `<img>` in the HTML: where its tag stands, and where its `src` value does, `=` and quotes included. */
type Image = { start: number; end: number; src?: { value: string; from: number; to: number } };

/** Every `<img>` as a browser reads it: of two `src` attributes the first counts. */
function imagesOf(html: string): Image[] {
	const images: Image[] = [];
	let image: Image | null = null;
	let attribute = "";
	let value = "";
	let after = 0;
	const ignore = () => {};
	const close = (end: number) => {
		if (image) images.push({ ...image, end: end + 1 });
		image = null;
	};
	const callbacks: TokenizerCallbacks = {
		onopentagname(start, end) {
			image = html.slice(start, end).toLowerCase() === "img" ? { start: start - 1, end } : null;
		},
		onattribname(start, end) {
			attribute = html.slice(start, end).toLowerCase();
			value = "";
			after = end;
		},
		onattribdata(start, end) {
			value += html.slice(start, end);
		},
		onattribentity(codepoint) {
			value += String.fromCodePoint(codepoint);
		},
		onattribend(_quote, end) {
			if (image && attribute === "src") image.src ??= { value, from: after, to: end };
		},
		onopentagend: close,
		onselfclosingtag: close,
		onclosetag: ignore,
		ontext: ignore,
		ontextentity: ignore,
		oncdata: ignore,
		oncomment: ignore,
		ondeclaration: ignore,
		onprocessinginstruction: ignore,
		onend: ignore,
	};
	const tokenizer = new Tokenizer({ decodeEntities: true }, callbacks);
	tokenizer.write(html);
	tokenizer.end();
	return images;
}

/** A file's Content-ID as a reference names it. */
function fileContentId(file: Pick<AttachmentContent, "contentId">): string | undefined {
	return file.contentId?.replace(/^<|>$/g, "").trim();
}

/** The one file a reference means: as written first, then percent-decoded, as the composer and the reader look it up. */
function referencedId(value: string, known: { has: (id: string) => boolean }): string | undefined {
	for (const id of cidUrlIds(value)) {
		if (known.has(id)) return id;
		if (known.has(id.trim())) return id.trim();
	}
	return undefined;
}

/** The HTML without the `<img>`s with a `cid:` reference that `drop` picks. Everything else stays byte for byte. */
function withoutImages(html: string, drop: (value: string) => boolean): string {
	let result = "";
	let copied = 0;
	for (const { start, end, src } of imagesOf(html)) {
		if (!src || !cidUrlIds(src.value).length || !drop(src.value)) continue;
		result += html.slice(copied, start);
		copied = end;
	}
	return result + html.slice(copied);
}

/**
 * The HTML without the pictures no file of the message answers: they would arrive as broken pictures. Such a reference
 * comes from a forwarded mail that quoted a picture without carrying it, or from a file removed while the message was
 * on its way. A file that cannot be read now is not among these: loading the files refuses the send first. For HTML
 * Kite's composer wrote; a mail app's own draft is submitted as it is.
 */
export function withoutUnansweredPictures(html: string, files: Pick<AttachmentContent, "contentId">[]): string {
	const known = new Set(files.map(fileContentId));
	return withoutImages(html, (value) => referencedId(value, known) === undefined);
}

/** The HTML without the pictures of a removed file that none of the remaining files answers. */
export function withoutRemovedPictures(
	html: string,
	removed: Pick<AttachmentContent, "contentId">,
	remaining: Pick<AttachmentContent, "contentId">[],
): string {
	const gone = new Set([fileContentId(removed)]);
	const known = new Set(remaining.map(fileContentId));
	return withoutImages(
		html,
		(value) => referencedId(value, gone) !== undefined && referencedId(value, known) === undefined,
	);
}

/**
 * Settles the files and the HTML of a draft as it is sent, and returns that HTML. Marks each file in place (a copy
 * would lose which stored row it was read from). Of files that share a Content-ID the first is the one the text shows,
 * as in the reader and the composer.
 */
export function settleInlineFiles(
	files: Pick<AttachmentContent, "disposition" | "contentId">[],
	html: string | null | undefined,
): string | undefined {
	const sent = html ? withoutUnansweredPictures(html, files) : undefined;
	const ids = files.map(fileContentId);
	const known = new Set(ids);
	const shown = new Set<string>();
	for (const { src } of sent ? imagesOf(sent) : []) {
		const id = src && referencedId(src.value, known);
		if (id) shown.add(id);
	}
	files.forEach((file, index) => {
		const id = ids[index];
		// Taken out as it is used: a second file with the same Content-ID is not the one shown.
		if (id && shown.delete(id)) {
			file.disposition = "inline";
			file.contentId = id;
		} else {
			file.disposition = "attachment";
			file.contentId = null;
		}
	});
	return sent;
}

/**
 * Points each `<img>` of a picture that has a link at that address instead: one too large to travel with the mail is
 * sent as a download link, and this keeps it in its place in the text. `links` holds every picture by its Content-ID,
 * with null for one that travels with the mail. Everything else stays byte for byte.
 */
export function withLinkedPictures(html: string, links: ReadonlyMap<string, string | null>): string {
	if (!links.size) return html;
	let result = "";
	let copied = 0;
	for (const { src } of imagesOf(html)) {
		const id = src && referencedId(src.value, links);
		const url = id === undefined ? null : links.get(id);
		if (!src || !url) continue;
		result += `${html.slice(copied, src.from)}="${url.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`;
		copied = src.to;
	}
	return result + html.slice(copied);
}
