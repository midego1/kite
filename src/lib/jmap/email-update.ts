import { SCREENING_STATUS } from "@/lib/screener/screener-utils";
import { KEYWORD_FLAGGED, KEYWORD_SEEN } from "./constants";
import { decodeMailboxRef, roleToStatus } from "./ids";
import { buildEmailObject } from "./email-objects";
import { refuseDraftMove } from "./email-access";
import { snoozePatch } from "./kite-utils";
import { unescapePointerToken } from "./pointer-utils";
import type { messages } from "@/db/schema";
import type { JmapSetError, MailboxRef } from "./types";

type MessageRow = typeof messages.$inferSelect;

const NO_SNOOZE = { set: false } as const;

/** What an Email/set update writes, or why it is refused (the error object for `notUpdated`). */
export type EmailUpdatePlan = { set: Partial<MessageRow> } | { error: Record<string, unknown> };

/**
 * Plans one Email/set update once access is settled: keywords, a move and, with urn:kite:app, a snooze. Mail held in
 * the Screener leaves it by a decision about its sender, never by a move or a snooze.
 */
export function planEmailUpdate(
	row: MessageRow,
	patch: Record<string, unknown>,
	accessible: Set<string>,
	kite: boolean,
	now = new Date(),
): EmailUpdatePlan {
	const snoozes = kite && Object.hasOwn(patch, "kite:snoozedUntil");
	if (row.status === SCREENING_STATUS && (snoozes || touchesMailboxIds(patch)))
		return { error: { type: "forbidden", description: "Mail held in the Screener is approved or denied in Kite" } };
	const malformed = malformedPatch(patch);
	if (malformed) return { error: malformed };
	const move = targetFromMailboxIds(row, patch, accessible);
	if (move && "error" in move) return { error: move.error };
	// Snoozing needs the same access as moving (the web asks full access too), and is judged where the patch leaves
	// the email: a move out of the Inbox and a snooze in one patch is refused, as the web cannot do both.
	const snooze = snoozes ? snoozePatch(patch, { ...row, status: move?.status ?? row.status }, now) : NO_SNOOZE;
	if ("error" in snooze)
		return { error: { type: "invalidProperties", properties: ["kite:snoozedUntil"], description: snooze.error } };
	const flags = keywordsFromPatch(patch);
	const set: Partial<MessageRow> = {};
	if (flags.read !== undefined) set.read = flags.read;
	if (flags.starred !== undefined) set.starred = flags.starred;
	if (move?.status !== undefined) set.status = move.status;
	if (move?.folderId !== undefined) set.folderId = move.folderId;
	if (snooze.set) set.snoozedUntil = snooze.value;
	return { set };
}

/** `keywords` or `mailboxIds` in a form that would be skipped: not a set, or given whole and by its entries at once. */
function malformedPatch(patch: Record<string, unknown>): JmapSetError | null {
	for (const property of ["keywords", "mailboxIds"]) {
		if (!Object.hasOwn(patch, property)) continue;
		if (Object.keys(patch).some((key) => key.startsWith(`${property}/`)))
			return { type: "invalidPatch", description: `Give ${property} whole or by its entries, not both` };
		const value = patch[property];
		// `keywords: null` sets the default, no keywords (RFC 8620 §5.3); an email is always in a mailbox.
		if (property === "keywords" && value === null) continue;
		if (!value || typeof value !== "object" || Array.isArray(value))
			return {
				type: "invalidProperties",
				properties: [property],
				description: `${property} must be an object whose values are true`,
			};
	}
	return null;
}

/** Where a patched `mailboxIds` puts the message: exactly one JMAP mailbox is supported. */
type MoveTarget = { status?: string; folderId?: string | null } | { error: Record<string, unknown> } | null;

/** The move a patch asks for; never into or out of Drafts (`refuseDraftMove`). */
function targetFromMailboxIds(row: MessageRow, patch: Record<string, unknown>, accessible: Set<string>): MoveTarget {
	return refuseDraftMove(row.status, requestedMove(row, patch, accessible));
}

function requestedMove(row: MessageRow, patch: Record<string, unknown>, accessible: Set<string>): MoveTarget {
	let ids: string[] | null = null;
	if (patch.mailboxIds && typeof patch.mailboxIds === "object") {
		ids = Object.entries(patch.mailboxIds as Record<string, boolean>)
			.filter(([, on]) => on)
			.map(([id]) => id);
	} else {
		const current = new Set(
			Object.keys(buildEmailObject(row, [], { fetchBodies: false, maxBodyValueBytes: 0 }).mailboxIds),
		);
		let touched = false;
		for (const [key, value] of Object.entries(patch)) {
			if (!key.startsWith("mailboxIds/")) continue;
			touched = true;
			// RFC 8620 §5.3: patch keys are JSON Pointers, so the `~` in a role ref arrives as `~0`.
			const id = unescapePointerToken(key.slice("mailboxIds/".length));
			if (value) current.add(id);
			else current.delete(id);
		}
		if (touched) ids = Array.from(current);
	}
	if (!ids) return null;
	if (ids.length !== 1)
		return {
			error: {
				type: "invalidProperties",
				properties: ["mailboxIds"],
				description: "A message belongs to exactly one mailbox",
			},
		};
	const ref: MailboxRef | null = decodeMailboxRef(ids[0]);
	if (!ref || !accessible.has(ref.mailboxId))
		return { error: { type: "invalidProperties", properties: ["mailboxIds"], description: "Unknown mailbox" } };
	if (ref.mailboxId !== row.mailboxId)
		return {
			error: {
				type: "invalidProperties",
				properties: ["mailboxIds"],
				description: "Messages cannot move between accounts' mailboxes",
			},
		};
	if (ref.kind === "account")
		return {
			error: {
				type: "invalidProperties",
				properties: ["mailboxIds"],
				description: "Choose a folder or system mailbox",
			},
		};
	if (ref.kind === "folder")
		return {
			status: row.direction === "outbound" && row.status !== "draft" ? "sent" : "received",
			folderId: ref.folderId,
		};
	if (ref.role === "sent" && row.direction === "inbound")
		return {
			error: {
				type: "invalidProperties",
				properties: ["mailboxIds"],
				description: "Received mail cannot be moved to Sent",
			},
		};
	return { status: roleToStatus(ref.role), folderId: null };
}

/** Whether a patch sets `mailboxIds` or one of its entries. */
function touchesMailboxIds(patch: Record<string, unknown>): boolean {
	return Object.keys(patch).some((key) => key === "mailboxIds" || key.startsWith("mailboxIds/"));
}

function keywordsFromPatch(patch: Record<string, unknown>): { read?: boolean; starred?: boolean } {
	const result: { read?: boolean; starred?: boolean } = {};
	const apply = (keyword: string, value: unknown) => {
		if (keyword === KEYWORD_SEEN) result.read = !!value;
		if (keyword === KEYWORD_FLAGGED) result.starred = !!value;
	};
	if (Object.hasOwn(patch, "keywords")) {
		const map = (patch.keywords ?? {}) as Record<string, boolean>;
		result.read = !!map[KEYWORD_SEEN];
		result.starred = !!map[KEYWORD_FLAGGED];
	}
	for (const [key, value] of Object.entries(patch)) {
		if (key.startsWith("keywords/")) apply(unescapePointerToken(key.slice("keywords/".length)), value);
	}
	return result;
}
