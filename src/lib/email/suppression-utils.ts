import { getEmailAddressList, normalizeEmailAddress, splitEmailAddressList } from "@/lib/email/address";
import { normalizeMessageId } from "@/lib/email/thread-lookup";

/**
 * Pure rules of the bounce and complaint list (ported from upstream Mailflare #376): reading a returned message's
 * report parts, and the refusal a send to a listed address gets. The database side is `suppression.ts`.
 */

export type SuppressionReason = "bounce" | "complaint";

/**
 * One address a report says should not be written to again, with what the report gave as the reason. `inferred`
 * marks a complaint whose report named no recipient, taken from the returned original's single To or Cc address.
 */
type ReturnedAddress = { address: string; reason: SuppressionReason; detail: string | null; inferred?: true };

/** What a returned message reports: the Message-ID of the original it returns, and the addresses it names. */
export type ReturnedReport = { originalMessageId: string | null; addresses: ReturnedAddress[] };

/** A part of the returned message, as `parseRawMime` gives its attachments. */
export type ReportPart = { type: string; content: ArrayBuffer | Uint8Array };

/** The answer code for a send refused because of the list; the composer asks once and sends again. */
const SUPPRESSED_RECIPIENT_CODE = "SUPPRESSED_RECIPIENT";

/** At most this many addresses are taken from one report, so a forged report cannot fill a list in one go. */
const MAX_REPORT_ADDRESSES = 50;

/** Only a report about a message sent this recently counts. */
export const REPORT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

const DELIVERY_STATUS_TYPES = new Set(["message/delivery-status", "message/global-delivery-status"]);
const FEEDBACK_REPORT_TYPE = "message/feedback-report";
const ORIGINAL_TYPES = new Set([
	"message/rfc822",
	"text/rfc822-headers",
	"message/global",
	"message/global-headers",
	"message/rfc822-headers",
]);
/** More than a report part needs: a larger part is not read. */
const MAX_PART_BYTES = 64 * 1024;

export class SuppressedRecipientError extends Error {
	readonly code = SUPPRESSED_RECIPIENT_CODE;
	constructor(readonly addresses: string[]) {
		super(
			`${addresses.join(", ")} ${addresses.length === 1 ? "has" : "have"} bounced or reported your mail as spam before. Confirm to send anyway.`,
		);
		this.name = "SuppressedRecipientError";
	}
}

/** Why a send that waited (scheduled, or held for Undo) was not delivered: an address bounced or complained meanwhile. */
export function suppressedAtDeliveryMessage(addresses: readonly string[]): string {
	return `Not sent: ${addresses.join(", ")} bounced or reported your mail as spam. Send it again and confirm, or remove the address in Settings, Bounced addresses.`;
}

/** The JSON body of a refused send. */
export function suppressedRecipientBody(error: SuppressedRecipientError) {
	return { error: error.message, code: SUPPRESSED_RECIPIENT_CODE, addresses: error.addresses };
}

/** The bare, lower-case address of a recipient entry such as `Name <a@b.test>`, or null when there is none. */
export function suppressionAddress(entry: string): string | null {
	const [address] = getEmailAddressList(entry);
	const bare = normalizeEmailAddress(address ?? "").replace(/^<|>$/g, "");
	return bare.includes("@") ? bare : null;
}

/** The listed addresses among `recipients` that the user did not confirm, each once, in the order given. */
export function refusedRecipients(
	recipients: readonly string[],
	listed: ReadonlySet<string>,
	confirmed: readonly string[] = [],
): string[] {
	const allowed = new Set(confirmed.map((entry) => suppressionAddress(entry)).filter(Boolean));
	const refused: string[] = [];
	for (const entry of recipients) {
		const address = suppressionAddress(entry);
		if (address && listed.has(address) && !allowed.has(address) && !refused.includes(address)) refused.push(address);
	}
	return refused;
}

function partBytes(content: ArrayBuffer | Uint8Array): Uint8Array {
	return content instanceof Uint8Array ? content : new Uint8Array(content);
}

function decodeText(bytes: Uint8Array): string {
	return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function partText(content: ArrayBuffer | Uint8Array): string | null {
	const bytes = partBytes(content);
	return bytes.byteLength > MAX_PART_BYTES ? null : decodeText(bytes);
}

/**
 * The header block of a returned original, read from its first `MAX_PART_BYTES` only: a bounce may return the whole
 * message, whose body can be far larger than its headers. A prefix cut inside the headers loses its unfinished line.
 */
function originalText(content: ArrayBuffer | Uint8Array): string {
	const bytes = partBytes(content);
	if (bytes.byteLength <= MAX_PART_BYTES) return decodeText(bytes);
	const text = decodeText(bytes.subarray(0, MAX_PART_BYTES)).replace(/^\s+/, "");
	const end = text.search(/\r?\n\r?\n/);
	return end >= 0 ? text.slice(0, end) : text.slice(0, text.lastIndexOf("\n") + 1);
}

/** Header-style fields, unfolded, in groups separated by blank lines (RFC 3464 §2.1, RFC 5965 §3.1). */
function fieldGroups(text: string): Map<string, string[]>[] {
	const groups: Map<string, string[]>[] = [];
	let current = new Map<string, string[]>();
	let last: { name: string; index: number } | null = null;
	for (const line of text.split(/\r?\n/)) {
		if (line.trim() === "") {
			if (current.size) groups.push(current);
			current = new Map();
			last = null;
			continue;
		}
		if (/^[ \t]/.test(line) && last) {
			const values = current.get(last.name)!;
			values[last.index] = `${values[last.index]} ${line.trim()}`;
			continue;
		}
		const colon = line.indexOf(":");
		if (colon <= 0) continue;
		const name = line.slice(0, colon).trim().toLowerCase();
		const values = current.get(name) ?? [];
		values.push(line.slice(colon + 1).trim());
		current.set(name, values);
		last = { name, index: values.length - 1 };
	}
	if (current.size) groups.push(current);
	return groups;
}

/** The address of a `Final-Recipient` or `Original-Rcpt-To` value such as `rfc822; a@b.test`. */
function typedAddress(value: string): string | null {
	const semicolon = value.indexOf(";");
	const type = semicolon >= 0 ? value.slice(0, semicolon).trim().toLowerCase() : "rfc822";
	if (type !== "rfc822" && type !== "utf-8") return null;
	return suppressionAddress(semicolon >= 0 ? value.slice(semicolon + 1) : value);
}

/**
 * The hard bounces of an RFC 3464 delivery status: the recipients whose `Action` is `failed` with a permanent (5.x.x)
 * `Status`. Delayed, relayed and temporary failures are not bounces.
 */
function hardBounces(text: string): ReturnedAddress[] {
	const found: ReturnedAddress[] = [];
	// The first group is about the whole message; the others are one recipient each.
	for (const group of fieldGroups(text).slice(1)) {
		const action = group.get("action")?.[0]?.toLowerCase();
		const status = group.get("status")?.[0]?.match(/^\s*(\d\.\d{1,3}\.\d{1,3})/)?.[1] ?? null;
		if (action !== "failed" || !status?.startsWith("5.")) continue;
		const recipient = group.get("final-recipient")?.[0] ?? group.get("original-recipient")?.[0];
		const address = recipient ? typedAddress(recipient) : null;
		if (address) found.push({ address, reason: "bounce", detail: status });
	}
	return found;
}

/**
 * The complaint of an RFC 5965 feedback report: the recipient who reported the message (`Original-Rcpt-To`), for
 * the `abuse` feedback type (the one a spam report sends) only. `fallbackRecipients` is the original's To and Cc,
 * used when the report leaves the recipient out (many do) and the original shows one address only (`inferred`).
 */
function complaints(text: string, fallbackRecipients: readonly string[] = []): ReturnedAddress[] {
	const [fields] = fieldGroups(text);
	if (!fields) return [];
	const type = fields.get("feedback-type")?.[0]?.toLowerCase() ?? "";
	if (type !== "abuse") return [];
	const named = (fields.get("original-rcpt-to") ?? []).map(typedAddress).filter((value): value is string => !!value);
	const fallback = fallbackRecipients.map(suppressionAddress).filter((value): value is string => !!value);
	if (named.length) return named.map((address) => ({ address, reason: "complaint", detail: type }));
	// The original's own headers never show Bcc, so the caller checks the stored recipients before counting this.
	if (new Set(fallback).size !== 1) return [];
	return [{ address: fallback[0], reason: "complaint", detail: type, inferred: true }];
}

/** The Message-ID and recipients of the returned original, read from its headers (the part before the body). */
function originalHeaders(text: string): { messageId: string | null; recipients: string[] } {
	const [headers] = fieldGroups(text.replace(/^\s+/, ""));
	if (!headers) return { messageId: null, recipients: [] };
	return {
		messageId: normalizeMessageId(headers.get("message-id")?.[0] ?? null),
		recipients: [...(headers.get("to") ?? []), ...(headers.get("cc") ?? [])].flatMap((value) =>
			splitEmailAddressList(value),
		),
	};
}

/**
 * Reads a returned message's report parts: a delivery status report (hard bounces) or a feedback report
 * (complaints), and the returned original's Message-ID. Null when the message has no report part. At most
 * `MAX_REPORT_ADDRESSES` addresses, each once.
 */
export function readReturnedReport(parts: readonly ReportPart[]): ReturnedReport | null {
	const typed = (types: (type: string) => boolean) =>
		parts.filter((part) => types(part.type.toLowerCase().split(";")[0].trim()));
	const [originalPart] = typed((type) => ORIGINAL_TYPES.has(type));
	const original = originalPart ? originalText(originalPart.content) : null;
	const headers = original ? originalHeaders(original) : { messageId: null, recipients: [] };
	const statuses = typed((type) => DELIVERY_STATUS_TYPES.has(type));
	const feedback = typed((type) => type === FEEDBACK_REPORT_TYPE);
	if (!statuses.length && !feedback.length) return null;
	const found = [
		...statuses.flatMap((part) => hardBounces(partText(part.content) ?? "")),
		...feedback.flatMap((part) => complaints(partText(part.content) ?? "", headers.recipients)),
	];
	const addresses: ReturnedAddress[] = [];
	for (const entry of found) {
		if (addresses.some((seen) => seen.address === entry.address)) continue;
		addresses.push(entry);
		if (addresses.length === MAX_REPORT_ADDRESSES) break;
	}
	return { originalMessageId: headers.messageId, addresses };
}
