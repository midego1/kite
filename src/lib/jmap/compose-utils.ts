import type { JmapSetError } from "./types";

/** A draft's own headers, as `Email/set` create sends them. */
type DraftHeaders = { messageId: string | null; inReplyTo: string | null; references: string[] };

/**
 * A Message-ID without its angle brackets: printable ASCII but `<`, `>` and `@` on both sides of one `@`, as RFC 5322
 * §3.6.4's `msg-id` takes (control characters, spaces and non-ASCII letters never reach a header).
 */
const BARE_MESSAGE_ID = /^[\x21-\x3b\x3d\x3f\x41-\x7e]+@[\x21-\x3b\x3d\x3f\x41-\x7e]+$/;

/** The header fields that hold Message-IDs, and the property each one is (RFC 8621 §4.1.3). */
const ID_PROPERTIES = new Map([
	["message-id", "messageId"],
	["in-reply-to", "inReplyTo"],
	["references", "references"],
]);

const strings = (list: unknown) =>
	Array.isArray(list) ? list.filter((item): item is string => typeof item === "string" && item.length > 0) : [];

const invalid = (properties: string[], description?: string): { error: JmapSetError } => ({
	error: { type: "invalidProperties", properties, ...(description ? { description } : {}) },
});

/**
 * Which of a create's properties gives each Message-ID list: the property itself or its `header:…:asMessageIds` form,
 * which RFC 8621 §4.6 lets a client send instead. Null gives nothing. One field given twice with different ids is
 * refused, and so is another form of In-Reply-To or References, because leaving it out would lose the conversation.
 */
function idListKeys(value: Record<string, unknown>): Map<string, string> | { error: JmapSetError } {
	const keys = new Map<string, string>();
	const otherForms: string[] = [];
	const ids = (key: string) => strings(value[key]).map((id) => id.trim().replace(/^<(.*)>$/, "$1"));
	for (const key of Object.keys(value)) {
		if (value[key] === undefined || value[key] === null) continue;
		const [prefix, name = "", ...form] = key.split(":");
		const header = prefix === "header" ? ID_PROPERTIES.get(name.trim().toLowerCase()) : undefined;
		if (header && form.join(":").toLowerCase() !== "asmessageids") {
			if (header !== "messageId") otherForms.push(key);
			continue;
		}
		const property = header ?? key;
		const earlier = keys.get(property);
		if (earlier === undefined) keys.set(property, key);
		else if (JSON.stringify(ids(earlier)) !== JSON.stringify(ids(key)))
			return invalid([earlier, key], "The same header field is given twice, with different ids");
	}
	return otherForms.length
		? invalid(otherForms, "Give these ids as inReplyTo or references, or as asMessageIds")
		: keys;
}

/**
 * The headers of an `Email/set` create, each as its property or its `asMessageIds` form (`idListKeys`): `messageId` (RFC 8621 §4.1.2.1, at most one id, kept with its angle brackets
 * as inbound rows keep theirs, so a client can find its own draft again with a `header` filter on Message-ID after an
 * answer was lost), the first `inReplyTo` id and every `references` id. Anything but one valid id refuses the draft
 * when `strict` (Kite's app, which relies on finding it again); other clients keep what they had before this was
 * read: the value is ignored and the draft is saved without one.
 */
export function draftHeaders(
	value: Record<string, unknown>,
	{ strict }: { strict: boolean },
): DraftHeaders | { error: JmapSetError } {
	const keys = idListKeys(value);
	if ("error" in keys) return keys;
	const list = (property: string) => value[keys.get(property) ?? property];
	const thread = { inReplyTo: strings(list("inReplyTo"))[0] ?? null, references: strings(list("references")) };
	const given = list("messageId");
	if (given === undefined || given === null || (Array.isArray(given) && given.length === 0))
		return { messageId: null, ...thread };
	const refusal = strict ? invalid([keys.get("messageId") ?? "messageId"]) : { messageId: null, ...thread };
	if (!Array.isArray(given) || given.length > 1 || typeof given[0] !== "string") return refusal;
	const bare = given[0].trim().replace(/^<(.*)>$/, "$1");
	if (bare.length > 250 || !BARE_MESSAGE_ID.test(bare)) return refusal;
	return { messageId: `<${bare}>`, ...thread };
}

/** The most addresses one submission may confirm, as the web's send (`confirmedSuppressed` in `validators.ts`). */
const MAX_CONFIRMED = 50;
const MAX_ADDRESS_LENGTH = 320;

/**
 * Kite's `confirmedSuppressed` on an `EmailSubmission/set` create: the recipients on the user's bounce and complaint
 * list that the person confirmed sending to anyway, as the web composer asks once before it sends. Anything that is not
 * a list of addresses confirms nothing, so the send is refused with `invalidRecipients` as before.
 */
export function submissionConfirmedSuppressed(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((item): item is string => typeof item === "string" && item.length > 0 && item.length <= MAX_ADDRESS_LENGTH)
		.slice(0, MAX_CONFIRMED);
}
