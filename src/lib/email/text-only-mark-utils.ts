/**
 * The composer marks a quote that holds only the text of a message (`text-only-quote-utils.ts`). A draft keeps the mark;
 * whatever leaves Kite goes without it.
 */
import { Tokenizer, type TokenizerCallbacks } from "htmlparser2";

const MARK_ATTRIBUTE = /^data-kite-text-only(-as)?$/i;
const SPACE = /\s/;

/** `html` without the mark's attributes. Text that only names them stays, and so does every other byte. */
export function withoutTextOnlyMarks(html: string): string {
	if (!/data-kite-text-only/i.test(html)) return html;
	const cuts: { start: number; end: number }[] = [];
	let marked = -1;
	const ignore = () => {};
	const callbacks: TokenizerCallbacks = {
		onattribname(start, end) {
			marked = MARK_ATTRIBUTE.test(html.slice(start, end)) ? start : -1;
		},
		onattribend(_quote, end) {
			if (marked < 0) return;
			// The space in front goes too, unless it is all that parts two other attributes.
			let start = marked;
			if (/^[\s/>]/.test(html.slice(end))) while (start > 0 && SPACE.test(html[start - 1])) start -= 1;
			cuts.push({ start, end });
		},
		onopentagname: ignore,
		onattribdata: ignore,
		onattribentity: ignore,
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
	let out = "";
	let kept = 0;
	for (const { start, end } of cuts) {
		out += html.slice(kept, start);
		kept = end;
	}
	return out + html.slice(kept);
}

/**
 * A prepared mail's HTML as it goes out, and what the row of the sent message takes over from that. Until then the row
 * keeps the mark: a send that is taken back or fails is a draft again, which needs it.
 */
export function asItLeaves({ html, sentHtml }: { html?: string; sentHtml?: string }): {
	sentHtml: string | undefined;
	row: { htmlBody?: string };
} {
	const stored = html && withoutTextOnlyMarks(html);
	return { sentHtml: sentHtml && withoutTextOnlyMarks(sentHtml), row: stored === html ? {} : { htmlBody: stored } };
}
