/**
 * What the files of a draft are in the mail that goes out, decided by the HTML that is sent: a file its text shows is
 * inline, with the Content-ID the text names; every other file is an ordinary attachment. A recipient therefore never
 * gets a file hidden as inline that the sender's text does not show.
 */
import { Tokenizer, type TokenizerCallbacks } from "htmlparser2";
import type { AttachmentContent } from "./attachment-types";
import { shownContentIds } from "./cid-reference-utils";
import { cidUrlIds } from "./cid-url-utils";

/**
 * Marks each file in place (a copy would lose which stored row it was read from). Of files that share a Content-ID the
 * first is the one the text shows, as in the reader and the composer.
 */
export function settleInlineFiles(
	files: Pick<AttachmentContent, "disposition" | "contentId">[],
	html: string | null | undefined,
): void {
	const shown = html ? shownContentIds(html) : new Set<string>();
	const taken = new Set<string>();
	for (const file of files) {
		const id = file.contentId?.replace(/^<|>$/g, "").trim();
		if (id && shown.has(id) && !taken.has(id)) {
			taken.add(id);
			file.disposition = "inline";
			file.contentId = id;
		} else {
			file.disposition = "attachment";
			file.contentId = null;
		}
	}
}

/**
 * Points each `<img>` whose Content-ID is in `links` at that address instead: a picture too large to travel with the
 * mail is sent as a download link, and this keeps it in its place in the text. Everything else stays byte for byte.
 */
export function withLinkedPictures(html: string, links: ReadonlyMap<string, string>): string {
	if (!links.size) return html;
	const edits: { from: number; to: number; url: string }[] = [];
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
			if (element !== "img" || attribute !== "src") return;
			const id = cidUrlIds(value).find((candidate) => links.has(candidate));
			if (id !== undefined) edits.push({ from: after, to: end, url: links.get(id) as string });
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
	let result = "";
	let copied = 0;
	for (const { from, to, url } of edits) {
		result += `${html.slice(copied, from)}="${url.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`;
		copied = to;
	}
	return result + html.slice(copied);
}
