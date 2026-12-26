import type { JmapSetError } from "./types";

/** A draft's own headers, as `Email/set` create sends them. */
type DraftHeaders = { messageId: string | null; inReplyTo: string | null; references: string[] };

/**
 * A Message-ID without its angle brackets: printable ASCII but `<`, `>` and `@` on both sides of one `@`, as RFC 5322
 * §3.6.4's `msg-id` takes (control characters, spaces and non-ASCII letters never reach a header).
 */
const BARE_MESSAGE_ID = /^[\x21-\x3b\x3d\x3f\x41-\x7e]+@[\x21-\x3b\x3d\x3f\x41-\x7e]+$/;

/**
 * The headers of an `Email/set` create: `messageId` (RFC 8621 §4.1.2.1, at most one id, kept with its angle brackets
 * as inbound rows keep theirs, so a client can find its own draft again with a `header` filter on Message-ID after an
 * answer was lost), the first `inReplyTo` id and every `references` id. Anything but one valid id refuses the draft
 * when `strict` (Kite's app, which relies on finding it again); other clients keep what they had before this was
 * read: the value is ignored and the draft is saved without one.
 */
export function draftHeaders(
	value: Record<string, unknown>,
	{ strict }: { strict: boolean },
): DraftHeaders | { error: JmapSetError } {
	const strings = (list: unknown) =>
		Array.isArray(list) ? list.filter((item): item is string => typeof item === "string" && item.length > 0) : [];
	const thread = { inReplyTo: strings(value.inReplyTo)[0] ?? null, references: strings(value.references) };
	const given = value.messageId;
	if (given === undefined || given === null || (Array.isArray(given) && given.length === 0))
		return { messageId: null, ...thread };
	const invalid = strict
		? { error: { type: "invalidProperties", properties: ["messageId"] } as JmapSetError }
		: { messageId: null, ...thread };
	if (!Array.isArray(given) || given.length > 1 || typeof given[0] !== "string") return invalid;
	const bare = given[0].trim().replace(/^<(.*)>$/, "$1");
	if (bare.length > 250 || !BARE_MESSAGE_ID.test(bare)) return invalid;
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
