import type { messages } from "@/db/schema";
import { listJmapMailboxes } from "./access";
import { withBodies } from "./email-bodies";
import { JmapError } from "./errors";
import { buildEmailObject, loadAttachmentsByMessage, resolveHeaderProperty } from "./email-objects";
import { kiteEmailValues } from "./kite";
import { KITE_EMAIL_PROPERTIES, requestedKiteProperties } from "./kite-utils";
import { unescapePointerToken } from "./pointer-utils";
import type { JmapContext, JmapSetError } from "./types";

type MessageRow = typeof messages.$inferSelect;

/** The property a patch key changes: a key is a JSON Pointer without its leading slash (RFC 8620 §5.3). */
function patchedProperty(key: string): string {
	return unescapePointerToken(key.split("/", 1)[0]);
}

/**
 * The patch keys of properties an update cannot write: every one but `keywords`, `mailboxIds` and, with urn:kite:app,
 * `kite:snoozedUntil`. An email's headers and body never change once it exists (RFC 8621 §4.1).
 */
function fixedPatchKeys(patch: Record<string, unknown>, kite: boolean): string[] {
	return Object.keys(patch).filter((key) => {
		if (key === "kite:snoozedUntil") return !kite;
		const property = patchedProperty(key);
		return property !== "keywords" && property !== "mailboxIds";
	});
}

/** The SetError for keys that change what cannot be changed, naming each property once. */
function fixedPropertiesError(keys: string[]): JmapSetError {
	return {
		type: "invalidProperties",
		properties: [...new Set(keys.map(patchedProperty))],
		description: "Only keywords and mailboxIds of an existing email can be changed",
	};
}

/** Equal as JSON values, whatever the order of an object's keys. */
function sameJson(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
	const [left, right] = [a as Record<string, unknown>, b as Record<string, unknown>];
	const keys = Object.keys(left);
	return (
		keys.length === Object.keys(right).length &&
		keys.every((key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]))
	);
}

/** A client's body value with the flags it left out, which are false by default (RFC 8621 §4.1.4). */
function withValueFlags(value: unknown): unknown {
	return value && typeof value === "object" ? { isEncodingProblem: false, isTruncated: false, ...value } : value;
}

/** What a patch key points at in the email; undefined where there is nothing (never inside an array, RFC 8620 §5.3). */
function valueAt(email: Record<string, unknown>, key: string): unknown {
	return key.split("/").reduce<unknown>((value, token) => {
		if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
		const name = unescapePointerToken(token);
		return Object.hasOwn(value, name) ? (value as Record<string, unknown>)[name] : undefined;
	}, email);
}

/** The email as `Email/get` answers it, with the `header:` and, with urn:kite:app, `kite:` properties of `names`. */
async function currentEmail(ctx: JmapContext, row: MessageRow, names: string[]): Promise<Record<string, unknown>> {
	const {
		rows: [full],
		sizes,
	} = await withBodies(ctx, [row], names);
	const attachments = await loadAttachmentsByMessage(ctx, [row.id]);
	const wanted = requestedKiteProperties(KITE_EMAIL_PROPERTIES, names, !!ctx.kite);
	const kite = wanted.size
		? await kiteEmailValues(ctx, [full], attachments, wanted, await listJmapMailboxes(ctx))
		: undefined;
	const headers = names.filter((name) => name.startsWith("header:"));
	return {
		...buildEmailObject(full, attachments.get(row.id) ?? [], {
			fetchBodies: true,
			maxBodyValueBytes: 0,
			bodyBytes: sizes.get(row.id),
		}),
		...Object.fromEntries(headers.map((name) => [name, resolveHeaderProperty(row, name)])),
		...kite?.get(row.id),
	};
}

/**
 * The refusal of a patch that names properties an update cannot write, or null. A client may send back the whole email
 * it read (RFC 8620 §5.3), so a property with the value it already has is fine.
 */
export async function refuseFixedProperties(
	ctx: JmapContext,
	row: MessageRow,
	patch: Record<string, unknown>,
): Promise<JmapSetError | null> {
	const keys = fixedPatchKeys(patch, !!ctx.kite);
	if (!keys.length) return null;
	let email: Record<string, unknown>;
	try {
		email = await currentEmail(ctx, row, [...new Set(keys.map(patchedProperty))]);
	} catch (error) {
		// Whether the client sent back the body it was given cannot be told now, so it is not told that it changed it.
		if (!(error instanceof JmapError) || (error.type !== "serverUnavailable" && error.type !== "serverFail"))
			throw error;
		return { type: "serverFail", description: error.message };
	}
	const bodyValues = email.bodyValues as Record<string, unknown>;
	const unchanged = (key: string) => {
		const value = patch[key];
		// Email/get answers only the values it was asked to fetch, so a client may hold fewer than there are.
		if (key === "bodyValues" && value && typeof value === "object" && !Array.isArray(value))
			return Object.entries(value).every(([id, body]) => sameJson(withValueFlags(body), bodyValues[id]));
		if (/^bodyValues\/[^/]+$/.test(key)) return sameJson(withValueFlags(value), valueAt(email, key));
		return sameJson(value, valueAt(email, key));
	};
	const changed = keys.filter((key) => !unchanged(key));
	return changed.length ? fixedPropertiesError(changed) : null;
}
