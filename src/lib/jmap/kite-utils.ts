import { deriveSenderAuthWarning } from "@/components/messages/sender-auth-warning-utils";
import type { SenderAuthWarning } from "@/components/messages/sender-auth-warning-types";
import { assessAttachmentRisk, isZipAttachment, mergeRisks, needsRiskReview } from "@/lib/email/attachment-risk";
import type { AttachmentRiskLevel } from "@/lib/email/attachment-risk-types";
import { attachmentBlobId } from "./ids";
import type { Filter } from "./types";

/** The property that says an email shows its text because Kite could not read its HTML now; asking later may work. */
export const KITE_BODY_UNAVAILABLE = "kite:bodyUnavailable";

/**
 * What `urn:kite:app` adds to JMAP (B5 of the macOS plan): Email and Mailbox properties and an Email/query filter that
 * a request gets only when its `using` names the capability. Each is answered only when asked for by name, so the
 * default property lists stay as RFC 8621 has them.
 */
export const KITE_EMAIL_PROPERTIES = [
	"kite:authWarning",
	"kite:attachmentRisk",
	"kite:snoozedUntil",
	"kite:noteCount",
	KITE_BODY_UNAVAILABLE,
] as const;
export const KITE_MAILBOX_PROPERTIES = ["kite:color", "kite:unreadEmails", "kite:totalEmails"] as const;
/** The Kite Mailbox properties that are counts: a mail change may change them (Mailbox/changes' `updatedProperties`). */
export const KITE_MAILBOX_COUNT_PROPERTIES = ["kite:unreadEmails", "kite:totalEmails"] as const;
const KITE_EMAIL_FILTERS = ["kite:screening"] as const;

export type KiteEmailProperty = (typeof KITE_EMAIL_PROPERTIES)[number];

/** What the session's `urn:kite:app` says about mail, so an app can tell a server that has them from one before. */
export function kiteMailSurface() {
	return {
		emailProperties: [...KITE_EMAIL_PROPERTIES],
		mailboxProperties: [...KITE_MAILBOX_PROPERTIES],
		emailQueryFilters: [...KITE_EMAIL_FILTERS],
	};
}

/** The Kite properties a get asks for by name; none without the capability. */
export function requestedKiteProperties<Name extends string>(
	known: readonly Name[],
	properties: readonly string[] | null | undefined,
	kite: boolean,
): Set<Name> {
	if (!kite || !properties) return new Set();
	return new Set(known.filter((name) => properties.includes(name)));
}

/**
 * Mail held in the Screener is logged under its own key (migration 0121), read only by requests that name
 * `urn:kite:app`, so a client without it never sees the log move for held mail.
 */
const HELD_SUFFIX = "~held";

function heldKey(mailboxId: string): string {
	return `${mailboxId}${HELD_SUFFIX}`;
}

export function isHeldKey(key: string): boolean {
	return key.endsWith(HELD_SUFFIX);
}

/** The log keys an account reads: its mailboxes, and with the capability their held keys too. */
export function logKeysFor(mailboxIds: readonly string[], kite: boolean): string[] {
	return kite ? [...mailboxIds, ...mailboxIds.map(heldKey)] : [...mailboxIds];
}

/** The log keys of `mailboxIds` among `keys`: a mailbox and its held key are new or old together. */
export function keysOfMailboxes(keys: readonly string[], mailboxIds: ReadonlySet<string>): string[] {
	return keys.filter((key) => mailboxIds.has(isHeldKey(key) ? key.slice(0, -HELD_SUFFIX.length) : key));
}

function filterConditions(filter: Filter): Filter[] {
	return "operator" in filter ? (filter.conditions ?? []).flatMap(filterConditions) : [filter];
}

/** Whether a filter names `kite:screening` anywhere; such a query reads held mail, every other one leaves it out. */
export function mentionsScreening(filter: Filter | null | undefined): boolean {
	return !!filter && filterConditions(filter).some((condition) => Object.hasOwn(condition, "kite:screening"));
}

/** The first `kite:` filter key of a filter, which a request without the capability may not use. */
export function kiteFilterKey(filter: Filter | null | undefined): string | null {
	if (!filter) return null;
	for (const condition of filterConditions(filter))
		for (const key of Object.keys(condition)) if (key.startsWith("kite:")) return key;
	return null;
}

/**
 * `kite:authWarning`: the reader's sender warning (`deriveSenderAuthWarning`) from the stored signals and the
 * display-name check, for received mail only. The matched contact's address goes to a full-access reader only, as in
 * the web reader; anyone else learns that a name matched.
 */
export function authWarningFor(
	row: { direction: string; spamSignals: string | null },
	spoofedMatch: string | null,
	fullAccess: boolean,
): SenderAuthWarning | null {
	if (row.direction !== "inbound") return null;
	return deriveSenderAuthWarning(row.spamSignals, spoofedMatch === null ? null : fullAccess ? spoofedMatch : true);
}

export type KiteAttachmentRisk = {
	level: AttachmentRiskLevel;
	attachments: Array<{ blobId: string; level: AttachmentRiskLevel; reasons: string[]; archive: boolean }>;
};

/**
 * `kite:attachmentRisk`: the attachments the web sends through its warning first (`needsRiskReview`: flagged by name
 * or declared type, or an archive whose contents only the server reads), with the most serious level among them;
 * null when there is none. JMAP downloads are never gated, so this is how an app knows to warn first.
 */
export function attachmentRiskFor(
	attachments: ReadonlyArray<{ id: string; filename: string; contentType: string }>,
): KiteAttachmentRisk | null {
	const flagged = attachments
		.map((attachment) => ({ attachment, input: { filename: attachment.filename, type: attachment.contentType } }))
		.filter(({ input }) => needsRiskReview(input))
		.map(({ attachment, input }) => ({
			blobId: attachmentBlobId(attachment.id),
			...assessAttachmentRisk(input),
			archive: isZipAttachment(input),
		}));
	if (flagged.length === 0) return null;
	return { level: mergeRisks(...flagged).level, attachments: flagged };
}

/** RFC 8620 §1.4 UTCDate, the form `kite:snoozedUntil` is set with. */
const UTC_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** A patch's `kite:snoozedUntil`: absent, a time (null wakes the email) or why it cannot be set. */
export function snoozePatch(
	patch: Record<string, unknown>,
	row: { direction: string; status: string },
	now: Date,
): { set: false } | { set: true; value: Date | null } | { error: string } {
	if (!Object.hasOwn(patch, "kite:snoozedUntil")) return { set: false };
	const value = patch["kite:snoozedUntil"];
	if (row.direction !== "inbound") return { error: "Only received mail can be snoozed" };
	if (value === null) return { set: true, value: null };
	if (typeof value !== "string" || !UTC_DATE.test(value))
		return { error: "kite:snoozedUntil must be a UTCDate or null" };
	const date = new Date(value);
	// `Date` rolls an impossible day or time over (February 30 becomes March 2), so the parsed time must read back as
	// the one given.
	if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 19) !== value.slice(0, 19))
		return { error: "kite:snoozedUntil must be a UTCDate or null" };
	if (date <= now) return { error: "Choose a future snooze time" };
	// As in the web: only received mail (the Inbox or one of the mailbox's folders) is snoozed; waking it works
	// wherever it is.
	if (row.status !== "received") return { error: "Only mail in the Inbox or one of its folders can be snoozed" };
	return { set: true, value: date };
}
