/**
 * The `<img>`s of a message being written that name their file by Content-ID (`cid:`): which of them leave the HTML,
 * and where one points when its file travels as a link. Everything else of the HTML stays byte for byte.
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
			// A browser reads `<image>` as `<img>`.
			image = /^(?:img|image)$/i.test(html.slice(start, end)) ? { start: start - 1, end } : null;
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
			// A NUL reaches a browser's attribute as U+FFFD.
			if (image && attribute === "src")
				image.src ??= { value: value.replaceAll("\u0000", "\ufffd"), from: after, to: end };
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
	// A browser ends `<![CDATA[` in HTML at the first `>`; the stand-in has the same length, so positions hold.
	tokenizer.write(html.replaceAll("<![CDATA[", "<!(CDATA("));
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
 * Whether a file is there that no picture of `html` names: a reference Kite cannot match may then be that file's,
 * spelled in a way the lookup does not follow.
 */
export function hasUnnamedFile(html: string, files: Pick<AttachmentContent, "contentId">[]): boolean {
	const known = new Set(files.map(fileContentId));
	const named = new Set(imagesOf(html).flatMap(({ src }) => (src && referencedId(src.value, known)) || []));
	return named.size < files.length;
}

/** A file's Content-ID or file name in the loose spelling a new reference may use for it. */
function looseFileNames(files: Pick<AttachmentContent, "contentId" | "filename">[]): Set<string> {
	const names = new Set<string>();
	for (const file of files) {
		const id = fileContentId(file);
		if (id) names.add(looseId(id));
		const filename = file.filename.trim();
		if (filename) names.add(filename.toLowerCase());
	}
	return names;
}

/** One reading of a reference, without angle brackets or letter case. */
function looseId(value: string): string {
	return value.trim().replace(/^<|>$/g, "").trim().toLowerCase();
}

/**
 * The HTML without the pictures that are new with it and have no file: `stored`, the draft as it is stored, did not name
 * them and no file of the message answers them. Such a picture was removed from the message meanwhile, or never had a
 * file, and would arrive broken. A reference the stored draft already holds stays, however it is spelled: a mail app may
 * name a file in ways Kite cannot follow, and a broken picture is less bad than a lost one. A file also answers a new
 * reference by its Content-ID without angle brackets or letter case, or by its file name.
 */
export function withoutNewUnansweredPictures(
	html: string,
	stored: string | null,
	files: Pick<AttachmentContent, "contentId" | "filename">[],
): string {
	const held = new Set(imagesOf(stored ?? "").flatMap(({ src }) => (src ? cidUrlIds(src.value) : [])));
	const known = new Set(files.map(fileContentId));
	const loose = looseFileNames(files);
	// Compared by every reading of the address, so that the same one encoded anew is still held.
	return withoutImages(
		html,
		(value) =>
			!cidUrlIds(value).some((id) => held.has(id)) &&
			referencedId(value, known) === undefined &&
			!cidUrlIds(value).some((id) => loose.has(looseId(id))),
	);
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
