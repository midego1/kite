import { findSpoofedSenderContacts } from "@/lib/contacts/spoofed-sender";
import { SPOOFED_SENDER_LOOKUP_TIMEOUT_MS, settleWithin } from "@/lib/contacts/spoofed-sender-utils";
import type { AttachmentRow } from "@/lib/email/attachment-storage-types";
import { automaticMailboxColors, mailboxLabelColor } from "@/components/messages/label-colors-utils";
import { readLayoutPreferences } from "@/lib/preferences/layout";
import { buildMessageCounts } from "@/app/api/messages/counts/utils";
import type { FolderCount, MessageFolder } from "@/hooks/types";
import type { CountRow } from "@/lib/messages/count-rows";
import { attachmentRiskFor, authWarningFor, KITE_BODY_UNAVAILABLE, type KiteEmailProperty } from "./kite-utils";
import { encodeMailboxRef, SYSTEM_ROLES } from "./ids";
import type { AccessibleMailbox, JmapContext, SystemRole } from "./types";

type KiteRow = {
	id: string;
	userId: string;
	mailboxId: string | null;
	threadId: string | null;
	direction: string;
	fromAddr: string;
	spamSignals: string | null;
	snoozedUntil: Date | null;
	bodyUnavailable?: true;
};

function missingTable(error: unknown): boolean {
	return /no such table/i.test(String(error));
}

/**
 * Each email's note count (`kite:noteCount`): the notes of its conversation as the reader lists them
 * (`conversationCondition` in src/lib/notes/service.ts), in one statement. Zero before migration 0115.
 */
async function noteCounts(ctx: JmapContext, rows: readonly KiteRow[]): Promise<Map<string, number>> {
	const keyed = rows
		.filter((row): row is KiteRow & { mailboxId: string } => !!row.mailboxId)
		.map((row) => [row.id, row.mailboxId, row.threadId ?? row.id]);
	if (keyed.length === 0) return new Map();
	try {
		const { results } = await ctx.env.DB.prepare(
			`SELECT json_extract(j.value, '$[0]') AS id, (SELECT count(*) FROM conversation_notes n
				WHERE n.mailbox_id = json_extract(j.value, '$[1]') AND (n.thread_key = json_extract(j.value, '$[2]')
					OR n.thread_key = json_extract(j.value, '$[0]')
					OR n.thread_key IN (SELECT m.id FROM messages m WHERE m.mailbox_id = json_extract(j.value, '$[1]')
						AND m.thread_id = json_extract(j.value, '$[2]')))) AS notes
			FROM json_each(?) j`,
		)
			.bind(JSON.stringify(keyed))
			.all<{ id: string; notes: number }>();
		return new Map(results.map((row) => [row.id, Number(row.notes)]));
	} catch (error) {
		if (missingTable(error)) return new Map();
		throw error;
	}
}

/**
 * The display-name check of every received email, read once per mailbox owner; an owner whose contacts take longer
 * than the reader waits (`SPOOFED_SENDER_LOOKUP_TIMEOUT_MS`) is answered without it, as the reader opens mail.
 */
async function spoofedMatches(ctx: JmapContext, rows: readonly KiteRow[]): Promise<Map<string, string | null>> {
	const byOwner = new Map<string, string[]>();
	for (const row of rows) {
		if (row.direction !== "inbound") continue;
		const list = byOwner.get(row.userId);
		if (list) list.push(row.fromAddr);
		else byOwner.set(row.userId, [row.fromAddr]);
	}
	const matches = new Map<string, string | null>();
	await Promise.all(
		[...byOwner].map(async ([owner, fromAddrs]) => {
			const found = await settleWithin(
				findSpoofedSenderContacts(ctx.env, owner, fromAddrs),
				SPOOFED_SENDER_LOOKUP_TIMEOUT_MS,
				new Map<string, string | null>(),
				() => console.warn("Display-name contact check timed out; answering kite:authWarning without it"),
			);
			for (const [fromAddr, match] of found) matches.set(`${owner}\n${fromAddr}`, match);
		}),
	);
	return matches;
}

/** The Kite properties asked for (`wanted`) of each row, keyed by email id. */
export async function kiteEmailValues(
	ctx: JmapContext,
	rows: readonly KiteRow[],
	attachments: ReadonlyMap<string, readonly AttachmentRow[]>,
	wanted: ReadonlySet<KiteEmailProperty>,
	mailboxes: readonly AccessibleMailbox[],
): Promise<Map<string, Record<string, unknown>>> {
	const values = new Map<string, Record<string, unknown>>(rows.map((row) => [row.id, {}]));
	if (wanted.size === 0) return values;
	const [notes, spoofed] = await Promise.all([
		wanted.has("kite:noteCount") ? noteCounts(ctx, rows) : new Map<string, number>(),
		wanted.has("kite:authWarning") ? spoofedMatches(ctx, rows) : new Map<string, string | null>(),
	]);
	const fullAccess = new Set(
		mailboxes.filter((mailbox) => mailbox.permission === "full_access").map((mailbox) => mailbox.id),
	);
	for (const row of rows) {
		const value = values.get(row.id)!;
		if (wanted.has("kite:authWarning"))
			value["kite:authWarning"] = authWarningFor(
				row,
				spoofed.get(`${row.userId}\n${row.fromAddr}`) ?? null,
				!!row.mailboxId && fullAccess.has(row.mailboxId),
			);
		if (wanted.has("kite:attachmentRisk"))
			value["kite:attachmentRisk"] = attachmentRiskFor(attachments.get(row.id) ?? []);
		if (wanted.has("kite:snoozedUntil")) value["kite:snoozedUntil"] = row.snoozedUntil?.toISOString() ?? null;
		if (wanted.has("kite:noteCount")) value["kite:noteCount"] = notes.get(row.id) ?? 0;
		if (wanted.has(KITE_BODY_UNAVAILABLE)) value[KITE_BODY_UNAVAILABLE] = !!row.bodyUnavailable;
	}
	return values;
}

/**
 * `kite:color` of each Kite mailbox: the mark the web shows for it, the colour this user chose (Settings, the account's
 * layout) else its automatic one among every mailbox the user can open. A `#rrggbb` value.
 */
export async function mailboxColors(
	ctx: JmapContext,
	mailboxes: readonly AccessibleMailbox[],
): Promise<Map<string, string>> {
	const { layout } = await readLayoutPreferences(ctx.db, ctx.auth.userId);
	const automatic = automaticMailboxColors(mailboxes.map((mailbox) => mailbox.id));
	return new Map(
		mailboxes.map((mailbox) => [mailbox.id, mailboxLabelColor(layout?.labelColors, mailbox, automatic).value]),
	);
}

/** The web folder each system mailbox is (`getMessageFolder` in src/app/api/messages/counts/utils.ts). */
const ROLE_FOLDERS: Record<SystemRole, MessageFolder> = {
	inbox: "inbox",
	sent: "sent",
	drafts: "drafts",
	archive: "archived",
	junk: "spam",
	trash: "trash",
};

/**
 * `kite:unreadEmails` and `kite:totalEmails` of every JMAP mailbox: the numbers the web shows for it, added up by the
 * web's own `buildMessageCounts` from the web's own rows (`loadMessageCountRows`). They differ from RFC 8621's counts where the web's folders
 * differ from JMAP's mailboxes: snoozed mail is in no system mailbox until it comes back (JMAP keeps it in the Inbox),
 * and mail in a folder that is also archived counts as Archive. A Kite mailbox counts all its mail but the Screener's,
 * a folder all its mail. `fixed` holds the Kite mailboxes and their system mailboxes by JMAP id, `folders` the folders
 * by folder id; a folder with no mail is not in it.
 */
export function webMailboxCounts(
	rows: CountRow[],
	mailboxes: readonly AccessibleMailbox[],
): { fixed: Map<string, FolderCount>; folders: Record<string, FolderCount> } {
	const result = new Map<string, FolderCount>();
	if (mailboxes.length === 0) return { fixed: result, folders: {} };
	const counts = buildMessageCounts(rows, new Set(Object.values(ROLE_FOLDERS)));
	const none = (): FolderCount => ({ total: 0, unread: 0 });
	const byMailbox = new Map(counts.mailboxes.map((entry) => [entry.mailboxId, entry]));
	for (const mailbox of mailboxes) {
		const entry = byMailbox.get(mailbox.id);
		result.set(encodeMailboxRef({ kind: "account", mailboxId: mailbox.id }), {
			total: entry?.total ?? 0,
			unread: entry?.unread ?? 0,
		});
		for (const role of SYSTEM_ROLES)
			result.set(
				encodeMailboxRef({ kind: "role", mailboxId: mailbox.id, role }),
				entry?.folders?.[ROLE_FOLDERS[role]] ?? none(),
			);
	}
	return { fixed: result, folders: counts.customFolders };
}
