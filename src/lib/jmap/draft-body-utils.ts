/**
 * The body and files of an `Email/set` create (RFC 8621 §4.6), from `bodyStructure` or from `textBody`, `htmlBody` and
 * `attachments`. A draft keeps one plain text, one HTML and a list of files, so anything that would not come out of
 * those again as the client sent it refuses the create instead of being dropped.
 *
 * The accepted `bodyStructure` layouts, adapted from Mailflare commit 6342e4a by Oikantik Basu (AGPL-3.0):
 *
 *     message     = mixed | content
 *     mixed       = multipart/mixed [ content, file* ]
 *     content     = text/plain | text/html | alternative | related
 *     alternative = multipart/alternative [ text/plain?, (text/html | htmlRelated)? ]
 *     related     = multipart/related [ text/html | textAlternative, file* ]
 *     htmlRelated = multipart/related [ text/html, file* ]
 */
import { MAX_ATTACHMENT_COUNT } from "@/lib/email/attachment-limits-utils";
import { shownContentIds } from "@/lib/email/cid-reference-utils";
import type { DraftContent, DraftFile, JmapSetError } from "./types";

type Part = Record<string, unknown>;
type Bodies = { text?: string; html?: string };
/** A file as the structure names it, and whether it sits in a multipart/related. */
type Placed = DraftFile & { related: boolean };
type Reading = { bodyValues: Part; files: Placed[] };

class Refusal extends Error {
	constructor(readonly setError: JmapSetError) {
		super(setError.description);
	}
}

function refuse(description: string): never {
	throw new Refusal({ type: "invalidProperties", properties: ["bodyStructure"], description });
}

function asPart(value: unknown): Part | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Part) : null;
}

const given = (value: unknown) => value !== undefined && value !== null;

/** A client string: undefined when absent or empty; anything else that is not a string refuses the draft. */
function optional(part: Part, property: "type" | "disposition" | "cid" | "name"): string | undefined {
	const value = part[property];
	if (!given(value) || value === "") return undefined;
	return typeof value === "string" ? value : refuse(`A part's ${property} must be a string`);
}

/** The media type without parameters, in lower case; a part without one is `text/plain` (RFC 2045 §5.2). */
function mediaType(part: Part): string {
	return (optional(part, "type") ?? "text/plain").split(";")[0].trim().toLowerCase();
}

/** The value a text part names by `partId`, or undefined when `bodyValues` holds no string for it. */
function bodyValue(part: Part, bodyValues: Part): { value: string; entry: Part } | undefined {
	const id = part.partId;
	if ((typeof id !== "string" && typeof id !== "number") || !Object.hasOwn(bodyValues, id)) return undefined;
	const entry = asPart(bodyValues[id]);
	return entry && typeof entry.value === "string" ? { value: entry.value, entry } : undefined;
}

function hasSubParts(part: Part): boolean {
	return given(part.subParts) && !(Array.isArray(part.subParts) && part.subParts.length === 0);
}

function subParts(part: Part): Part[] {
	const list = part.subParts;
	if (given(part.partId) || given(part.blobId) || !Array.isArray(list) || list.length === 0)
		refuse("A multipart needs subParts and takes no partId or blobId");
	// Checked before the parts are read: more than the files and one body cannot be kept.
	if (list.length > MAX_ATTACHMENT_COUNT + 1) tooManyFiles();
	return list.map((item) => asPart(item) ?? refuse("Every part must be an object"));
}

function tooManyFiles(): never {
	throw new Refusal({
		type: "tooLarge",
		description: `A message can include at most ${MAX_ATTACHMENT_COUNT} attachments`,
	});
}

function readText(part: Part, reading: Reading, bodies: Bodies): void {
	const type = mediaType(part);
	if (type !== "text/plain" && type !== "text/html") refuse("This layout of parts cannot be kept in a draft");
	if (given(part.blobId) || hasSubParts(part)) refuse("A text body must be given by partId, not by blobId");
	const disposition = optional(part, "disposition");
	if (disposition && disposition.toLowerCase() !== "inline") refuse("The message body cannot be an attachment");
	const body = bodyValue(part, reading.bodyValues) ?? refuse("A text part needs a partId with a value in bodyValues");
	if (body.entry.isTruncated === true || body.entry.isEncodingProblem === true)
		refuse("A body value cannot be truncated or have an encoding problem");
	const key = type === "text/plain" ? "text" : "html";
	if (bodies[key] !== undefined) refuse(`Only one ${type} part can be kept`);
	bodies[key] = body.value;
}

function readFile(part: Part, related: boolean, reading: Reading): void {
	if (typeof part.blobId !== "string" || !part.blobId || given(part.partId) || hasSubParts(part))
		refuse("A file must be an uploaded blob given by blobId");
	const type = optional(part, "type");
	if (type && mediaType(part).startsWith("multipart/")) refuse("A file cannot be a multipart");
	if (reading.files.length === MAX_ATTACHMENT_COUNT) tooManyFiles();
	reading.files.push({
		blobId: part.blobId,
		name: optional(part, "name"),
		type,
		disposition: optional(part, "disposition")?.toLowerCase(),
		cid: optional(part, "cid"),
		related,
	});
}

/** `multipart/alternative`: plain text, then HTML, which may bring its inline images when `images` allows it. */
function readAlternative(part: Part, reading: Reading, bodies: Bodies, images: boolean): void {
	const parts = subParts(part);
	if (parts.length > 2) refuse("An alternative can keep one plain text and one HTML version");
	for (const child of parts) {
		if (bodies.html !== undefined) refuse("In an alternative the plain text must come before the HTML");
		if (images && mediaType(child) === "multipart/related") readRelated(child, reading, bodies, false);
		else readText(child, reading, bodies);
	}
}

/** `multipart/related`: the HTML (or, when `alternative` allows it, both versions), then what it shows. */
function readRelated(part: Part, reading: Reading, bodies: Bodies, alternative: boolean): void {
	const [root, ...files] = subParts(part);
	if (alternative && mediaType(root) === "multipart/alternative") readAlternative(root, reading, bodies, false);
	else readText(root, reading, bodies);
	if (bodies.html === undefined) refuse("A multipart/related needs an HTML body first");
	for (const file of files) readFile(file, true, reading);
}

function readContent(part: Part, reading: Reading, bodies: Bodies): void {
	const type = mediaType(part);
	if (type === "multipart/alternative") readAlternative(part, reading, bodies, true);
	else if (type === "multipart/related") readRelated(part, reading, bodies, true);
	else readText(part, reading, bodies);
}

/**
 * Only a file with a Content-ID can be inline: nothing shows one without it in place, and Kite hides inline files.
 * One the HTML shows is inline whatever the client said, because only inline files keep their Content-ID when the
 * message is sent. Otherwise it is inline when the client said so, or when it sits in a multipart/related and the
 * client said nothing.
 */
function placeFile({ related, ...file }: Placed, shown: Set<string>): DraftFile {
	const cid = file.cid?.replace(/^<|>$/g, "") || undefined;
	const inline = !!cid && (shown.has(cid) || file.disposition === "inline" || (related && !file.disposition));
	return { ...file, cid, disposition: inline ? "inline" : "attachment" };
}

function readStructure(value: Record<string, unknown>): DraftContent {
	const extra = ["textBody", "htmlBody", "attachments"].filter((property) => given(value[property]));
	if (extra.length)
		throw new Refusal({
			type: "invalidProperties",
			properties: ["bodyStructure", ...extra],
			description: "Give bodyStructure or textBody, htmlBody and attachments, not both",
		});
	const reading: Reading = { bodyValues: asPart(value.bodyValues) ?? {}, files: [] };
	const bodies: Bodies = {};
	const root = asPart(value.bodyStructure) ?? refuse("bodyStructure must be an object");
	if (mediaType(root) === "multipart/mixed") {
		const [content, ...files] = subParts(root);
		readContent(content, reading, bodies);
		for (const file of files) readFile(file, false, reading);
	} else {
		readContent(root, reading, bodies);
	}
	const shown = shownContentIds(bodies.html ?? "");
	return {
		text: bodies.text || null,
		html: bodies.html || null,
		files: reading.files.map((file) => placeFile(file, shown)),
		structured: true,
	};
}

/** A `textBody` or `htmlBody` that names no part. */
const namesNothing = (list: unknown) => !given(list) || (Array.isArray(list) && list.length === 0);

/** Text in `bodyValues` while no property names a part for it: a create that would lose it. */
function refuseUnnamedText(value: Record<string, unknown>): void {
	if (!namesNothing(value.textBody) || !namesNothing(value.htmlBody)) return;
	const entries = value.bodyValues && typeof value.bodyValues === "object" ? Object.values(value.bodyValues) : [];
	if (entries.map((entry) => asPart(entry)?.value ?? entry).some((text) => typeof text === "string" && text))
		throw new Refusal({
			type: "invalidProperties",
			properties: ["bodyValues"],
			description: "No textBody, htmlBody or bodyStructure names the text in bodyValues",
		});
}

/** `textBody` or `htmlBody`: nothing, or one part whose value is in `bodyValues`. */
function flatBody(value: Record<string, unknown>, property: "textBody" | "htmlBody"): string | null {
	const list = value[property];
	if (namesNothing(list)) return null;
	const part = Array.isArray(list) && list.length === 1 ? asPart(list[0]) : null;
	const body = part ? bodyValue(part, asPart(value.bodyValues) ?? {}) : undefined;
	if (!body)
		throw new Refusal({
			type: "invalidProperties",
			properties: [property],
			description: `${property} takes one part, with a partId whose value is in bodyValues`,
		});
	return body.value || null;
}

export function draftContent(value: Record<string, unknown>): DraftContent | { error: JmapSetError } {
	try {
		if (given(value.bodyStructure)) return readStructure(value);
		refuseUnnamedText(value);
		return {
			text: flatBody(value, "textBody"),
			html: flatBody(value, "htmlBody"),
			files: (value.attachments ?? []) as DraftFile[],
			structured: false,
		};
	} catch (error) {
		if (error instanceof Refusal) return { error: error.setError };
		throw error;
	}
}
