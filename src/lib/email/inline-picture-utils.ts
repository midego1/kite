/**
 * What the files of a draft are in the mail that goes out, decided by the HTML that is sent: a file an `<img>` of its
 * text names is inline, with that Content-ID; every other file is an ordinary attachment. Whether a style hides the
 * picture is not judged here (that takes a DOM): the composer lists such a file, so the sender still sees it.
 */
import { Tokenizer, type TokenizerCallbacks } from "htmlparser2";
import type { AttachmentContent } from "./attachment-types";
import { cidUrlIds } from "./cid-url-utils";

/** Calls `visit` for the `src` of each `<img>`, with where the value sits in the HTML, `=` and quotes included. */
function eachImageSource(html: string, visit: (value: string, from: number, to: number) => void): void {
	let element = "";
	let attribute = "";
	let value = "";
	let after = 0;
	const ignore = () => {};
	const callbacks: TokenizerCallbacks = {
		onopentagname(start, end) {
			element = html.slice(start, end).toLowerCase();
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
			if (element === "img" && attribute === "src") visit(value, after, end);
		},
		onopentagend: ignore,
		onclosetag: ignore,
		onselfclosingtag: ignore,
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
}

/** The one file a reference means: as written first, then percent-decoded, as the composer and the reader look it up. */
function referencedId(value: string, known: { has: (id: string) => boolean }): string | undefined {
	for (const id of cidUrlIds(value)) {
		if (known.has(id)) return id;
		if (known.has(id.trim())) return id.trim();
	}
	return undefined;
}

/**
 * Marks each file in place (a copy would lose which stored row it was read from). Of files that share a Content-ID the
 * first is the one the text shows, as in the reader and the composer.
 */
export function settleInlineFiles(
	files: Pick<AttachmentContent, "disposition" | "contentId">[],
	html: string | null | undefined,
): void {
	const ids = files.map((file) => file.contentId?.replace(/^<|>$/g, "").trim());
	const known = new Set(ids);
	const shown = new Set<string>();
	if (html)
		eachImageSource(html, (value) => {
			const id = referencedId(value, known);
			if (id) shown.add(id);
		});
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
	eachImageSource(html, (value, from, to) => {
		const id = referencedId(value, links);
		const url = id === undefined ? null : links.get(id);
		if (!url) return;
		result += `${html.slice(copied, from)}="${url.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`;
		copied = to;
	});
	return result + html.slice(copied);
}
