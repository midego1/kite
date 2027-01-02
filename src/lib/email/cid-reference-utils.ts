/**
 * The files an HTML body shows by `cid:` (RFC 2392): what an image, a media element, a `background` or a CSS
 * `url()` loads. A link to a file does not show it, and neither does text or a comment.
 *
 * It reads a client's own input, so it uses the tokenizer alone (htmlparser2's parser keeps a stack of open
 * elements and gets quadratically slower on deeply nested ones) and no pattern here can backtrack.
 */
import { Tokenizer, type TokenizerCallbacks } from "htmlparser2";
import { cidUrlIds } from "./cid-url-utils";

/** Elements whose `src` puts the file on screen or plays it. */
const SRC_ELEMENTS = new Set(["audio", "embed", "image", "img", "input", "source", "video"]);
/** Each alternative starts with a different character, and a quoted reference ends at the next quote. */
const CSS_URL = /url\(\s*(?:"(cid:[^"]*)"|'(cid:[^']*)'|(cid:[^\s"')]*))/gi;
/** Adds the Content-ID a `cid:` URL names, as written and percent-decoded; anything else is left alone. */
function addReference(found: Set<string>, value: string): void {
	for (const id of cidUrlIds(value)) found.add(id);
}

function addStyleReferences(found: Set<string>, css: string): void {
	for (const match of css.matchAll(CSS_URL)) addReference(found, match[1] ?? match[2] ?? match[3]);
}

/** The Content-IDs, without angle brackets, that `html` shows. */
export function shownContentIds(html: string): Set<string> {
	const found = new Set<string>();
	let element = "";
	let attribute = "";
	let value = "";
	let style = "";
	const ignore = () => {};
	const callbacks: TokenizerCallbacks = {
		onopentagname(start, end) {
			element = html.slice(start, end).toLowerCase();
		},
		onattribname(start, end) {
			attribute = html.slice(start, end).toLowerCase();
			value = "";
		},
		onattribdata(start, end) {
			value += html.slice(start, end);
		},
		onattribentity(codepoint) {
			value += String.fromCodePoint(codepoint);
		},
		onattribend() {
			if (attribute === "style") addStyleReferences(found, value);
			else if (attribute === "background" || attribute === "poster") addReference(found, value);
			else if (attribute === "src" && SRC_ELEMENTS.has(element)) addReference(found, value);
		},
		// A <style> element's content is raw text: nothing in it is a tag.
		ontext(start, end) {
			if (element === "style") style += html.slice(start, end);
		},
		onclosetag() {
			element = "";
		},
		onopentagend: ignore,
		onselfclosingtag: ignore,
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
	addStyleReferences(found, style);
	return found;
}
