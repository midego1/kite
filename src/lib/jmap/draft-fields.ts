import { formatEmailAddress, joinEmailAddressList } from "@/lib/email/address";
import { importFlags } from "./email-import-utils";
import type { EmailAddressObject, JmapSetError } from "./types";

/** What an `Email/set` create says besides its body, files and Message-IDs. */
type DraftFields = {
	from: string;
	to: string;
	cc: string;
	bcc: string;
	subject: string | null;
	starred: boolean;
};

const ADDRESS_LISTS = ["from", "to", "cc", "bcc", "replyTo"] as const;
/** The header fields Kite keeps as properties: a `header:` form of one would be a second answer nothing reads. */
const KEPT_HEADERS = new Set(["from", "to", "cc", "bcc", "subject", "reply-to"]);

const given = (value: unknown) => value !== undefined && value !== null;

function invalid(properties: string[], description: string): { error: JmapSetError } {
	return { error: { type: "invalidProperties", properties, description } };
}

/**
 * An `EmailAddress[]` (RFC 8621 §4.1.2.3), or null when the value is not one. An entry with neither a name nor an
 * address, as a client sends for an empty row, says nothing and is left out.
 */
function addresses(value: unknown): EmailAddressObject[] | null {
	if (!given(value)) return [];
	if (!Array.isArray(value)) return null;
	const list: EmailAddressObject[] = [];
	for (const item of value as unknown[]) {
		const { name, email } = (item ?? {}) as { name?: unknown; email?: unknown };
		if (typeof email !== "string" || (given(name) && typeof name !== "string")) return null;
		const display = typeof name === "string" && name.trim() ? name : null;
		if (email.trim()) list.push({ name: display, email });
		else if (display) return null;
	}
	return list;
}

const joined = (list: EmailAddressObject[]) =>
	joinEmailAddressList(list.map((item) => formatEmailAddress(item.email, item.name)));

const bare = (item: EmailAddressObject) => item.email.trim().toLowerCase();

/** The `header:` properties that give a field Kite keeps as a property, in any form and case; null sets nothing. */
function keptHeaderForms(value: Record<string, unknown>): string[] {
	return Object.keys(value).filter((key) => {
		const [prefix, name = ""] = key.split(":");
		return prefix === "header" && KEPT_HEADERS.has(name.trim().toLowerCase()) && given(value[key]);
	});
}

/**
 * The addresses, subject and flag of a create, or its refusal when one of them could not be kept as sent. Kite keeps no
 * Reply-To, so one is accepted only when it changes nothing: every address in it is the From address. A draft is
 * always `$seen`, as `Email/get` answers it. What is accepted without being kept is listed in docs/api.md.
 */
export function draftFields(value: Record<string, unknown>): DraftFields | { error: JmapSetError } {
	const headers = keptHeaderForms(value);
	if (headers.length) return invalid(headers, "Give this field as its own property, not as a header: property");
	const lists = {} as Record<(typeof ADDRESS_LISTS)[number], EmailAddressObject[]>;
	for (const property of ADDRESS_LISTS) {
		const list = addresses(value[property]);
		if (!list) return invalid([property], `${property} must be a list of addresses, each with an email`);
		lists[property] = list;
	}
	const [from, ...more] = lists.from;
	if (!from || more.length) return invalid(["from"], "A draft has exactly one From address");
	if (lists.replyTo.some((item) => bare(item) !== bare(from)))
		return invalid(["replyTo"], "Kite keeps no Reply-To, so replies always go to the From address");
	if (given(value.subject) && typeof value.subject !== "string")
		return invalid(["subject"], "subject must be a string");
	return {
		from: from.email,
		to: joined(lists.to),
		cc: joined(lists.cc),
		bcc: joined(lists.bcc),
		subject: typeof value.subject === "string" ? value.subject : null,
		starred: importFlags(value.keywords).starred,
	};
}

/**
 * Whether the database refused a row for its size: a D1 row holds at most 2 MB. Only the innermost cause says so in
 * its own words: Drizzle's message around it repeats the bound values, so a subject could say it too.
 */
function isRowTooBig(error: unknown): boolean {
	let cause = error;
	while ((cause as { cause?: unknown } | null)?.cause) cause = (cause as { cause: unknown }).cause;
	return /SQLITE_TOOBIG|string or blob too big/i.test(String(cause));
}

/**
 * The SetError of a create the database or storage failed, so the other creates of the call are still answered. The
 * error is only logged: a database error's message carries the SQL and its bound values.
 */
export function createFailure(error: unknown): JmapSetError {
	if (isRowTooBig(error))
		return { type: "tooLarge", description: "The message is larger than the database can hold as one draft" };
	console.error("JMAP Email/set create failed", error);
	return { type: "serverFail", description: "The draft could not be saved" };
}
