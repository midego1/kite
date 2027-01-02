import { getEmailAddress } from "./address";

/** The part of a draft a save writes and a person sees; null and "" are the same. */
export type DraftWords = Partial<
	Record<"fromAddr" | "toAddr" | "ccAddr" | "bccAddr" | "subject" | "textBody" | "htmlBody", string | null>
>;

/** Where the tag that is open at `from` ends, past its `>`; a `>` inside quotes ends nothing. -1 without an end. */
function tagEnd(html: string, from: number): number {
	const next = /["'>]/g;
	next.lastIndex = from;
	for (let found = next.exec(html); found; found = next.exec(html)) {
		if (found[0] === ">") return next.lastIndex;
		const closing = html.indexOf(found[0], next.lastIndex);
		if (closing < 0) return -1;
		next.lastIndex = closing + 1;
	}
	return -1;
}

/**
 * The HTML without the pictures of files on the draft. Removing a file takes its pictures out of the stored HTML too,
 * which is no other version of the message (`dropPicturesOf`, `withoutNewBrokenPictures`). By hand, since the browser
 * would load a parser for this alone; what it saves is HTML it wrote itself.
 */
export function withoutFilePictures(html: string): string {
	const pictures = /<(?:img|image)(?=[\s/])/gi;
	let result = "";
	let copied = 0;
	for (let found = pictures.exec(html); found; found = pictures.exec(html)) {
		const end = tagEnd(html, pictures.lastIndex);
		if (end < 0) break;
		if (/\bcid:/i.test(html.slice(found.index, end))) {
			result += html.slice(copied, found.index);
			copied = end;
		}
		pictures.lastIndex = end;
	}
	return result + html.slice(copied);
}

/**
 * Two 32-bit mixes over the UTF-16 units (cyrb53, public domain). It tells versions of one person's draft apart and
 * guards nothing. Web Crypto would not do: a browser has none on a server reached over plain http on the LAN.
 */
function mixed(text: string): string {
	let a = 0xdeadbeef;
	let b = 0x41c6ce57;
	for (let index = 0; index < text.length; index += 1) {
		const unit = text.charCodeAt(index);
		a = Math.imul(a ^ unit, 0x9e3779b1);
		b = Math.imul(b ^ unit, 0x5f356495);
	}
	a = Math.imul(a ^ (a >>> 16), 0x85ebca6b) ^ Math.imul(b ^ (b >>> 13), 0xc2b2ae35);
	b = Math.imul(b ^ (b >>> 16), 0x85ebca6b) ^ Math.imul(a ^ (a >>> 13), 0xc2b2ae35);
	return (b >>> 0).toString(16).padStart(8, "0") + (a >>> 0).toString(16).padStart(8, "0");
}

/**
 * Names the words a draft holds, so a save can say on which it was made. Worked out from the row itself, by the server
 * for what is stored and by the browser for what it sends: a save that was never answered is known again that way.
 */
export function draftVersion(words: DraftWords): string {
	const parts = [
		getEmailAddress(words.fromAddr ?? "").toLowerCase(),
		words.toAddr ?? "",
		words.ccAddr ?? "",
		words.bccAddr ?? "",
		words.subject ?? "",
		words.textBody ?? "",
		withoutFilePictures(words.htmlBody ?? ""),
	];
	// Half a surrogate pair is stored as U+FFFD. JSON keeps the parts apart.
	return mixed(JSON.stringify(parts.map((part) => part.replace(/[\ud800-\udfff]/gu, "\ufffd"))));
}
