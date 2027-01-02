import type {
	ConversationChange,
	ConversationRecord,
	ForgetChange,
	KeptConversation,
	KeptMessage,
	KeptMessagePatch,
} from "./conversation-copy-types";
import {
	LOCAL_COPY_MAX_AGE_MS,
	LOCAL_COPY_MAX_LISTS,
	isUsableRecord,
	localCopyKey,
	localCopyKind,
	type LocalCopyChange,
	type LocalCopyRecord,
} from "./local-copy-utils";
import { START_MAILBOXES_URL } from "@/lib/start/start-request-utils";

/**
 * The pure half of the kept conversations: which are held, changed and evicted. What of a conversation may be kept is
 * decided where the reader's answer arrives (src/components/messages/reader-thread-copy-utils.ts).
 */

/**
 * Conversations kept at most; the one opened longest ago goes first. About a day's reading: older mail is rarely
 * opened again, and every body kept is one more that can be read in this browser profile.
 * @public Exercised by the unit tests.
 */
export const CONVERSATION_COPY_MAX = 30;
/**
 * The longest conversation kept, in characters of JSON. Ordinary mail is 5,000 to 60,000 and a heavy newsletter 150,000;
 * what is longer holds embedded images or very long threads, and would push out many others.
 * @public Exercised by the unit tests.
 */
export const CONVERSATION_COPY_MAX_LENGTH = 300_000;
/**
 * All of them together (6 MB at two bytes a character): far below any browser's storage limit, and small enough that
 * the store is read whole for each write without being noticed.
 * @public Exercised by the unit tests.
 */
export const CONVERSATION_COPY_MAX_TOTAL = 3_000_000;

/** Whether a stored conversation may be shown to, and kept for, `user` running `build` at `now`. */
export function isUsableConversation(
	record: unknown,
	user: string,
	build: string,
	now: number,
): record is ConversationRecord {
	if (!record || typeof record !== "object") return false;
	const row = record as Partial<ConversationRecord>;
	return (
		row.user === user &&
		row.build === build &&
		typeof row.key === "string" &&
		row.key.startsWith(localCopyKey(user, "")) &&
		typeof row.at === "number" &&
		now - row.at <= LOCAL_COPY_MAX_AGE_MS &&
		row.at <= now + 60_000 &&
		Array.isArray(row.messageIds) &&
		typeof row.body === "string"
	);
}

const isText = (value: unknown) => typeof value === "string";
const isTextOrNone = (value: unknown) => value === null || value === undefined || isText(value);

/** Whether the reader can draw it: what it reads without looking is there and of the right kind. */
function isKeptMessage(value: unknown): value is KeptMessage {
	if (!value || typeof value !== "object") return false;
	const message = value as Record<string, unknown>;
	return (
		["id", "status", "direction", "fromAddr", "toAddr", "createdAt"].every((field) => isText(message[field])) &&
		["subject", "ccAddr", "textBody", "htmlBody", "threadId", "mailboxId"].every((field) =>
			isTextOrNone(message[field]),
		) &&
		Array.isArray(message.attachments) &&
		message.attachments.every((file: unknown) => !!file && typeof file === "object")
	);
}

/** The conversation a stored row holds, or null when the text is damaged: it is then treated as not there. */
export function parsedConversation(body: string): KeptConversation | null {
	try {
		const value = JSON.parse(body) as Partial<KeptConversation> | null;
		if (!value || !Array.isArray(value.messages) || !value.messages.every(isKeptMessage)) return null;
		if (!value.opened || typeof value.opened !== "object") return null;
		if (value.opened.message !== undefined && !isKeptMessage(value.opened.message)) return null;
		return value as KeptConversation;
	} catch {
		return null;
	}
}

function patchedMessage(message: KeptMessage, ids: ReadonlySet<string>, patch: KeptMessagePatch): KeptMessage {
	return ids.has(message.id) ? { ...message, ...patch } : message;
}

function patchedConversation(
	conversation: KeptConversation,
	messageIds: readonly string[],
	patch: KeptMessagePatch,
): KeptConversation {
	const ids = new Set(messageIds);
	const { message } = conversation.opened;
	return {
		...conversation,
		messages: conversation.messages.map((entry) => patchedMessage(entry, ids, patch)),
		opened: message ? { ...conversation.opened, message: patchedMessage(message, ids, patch) } : conversation.opened,
	};
}

function idsOf({ messages, opened }: KeptConversation): string[] {
	return [...new Set([...messages, ...(opened.message ? [opened.message] : [])].map(({ id }) => id))];
}

/**
 * `conversation`, asked for at `at`, with every later change made to it, or null when one of them ended it: an answer
 * from before an action must not bring back what the action changed.
 */
export function withLaterChanges(
	conversation: KeptConversation,
	at: number,
	changes: readonly ({ at: number } & ConversationChange)[],
): KeptConversation | null {
	const ids = new Set(idsOf(conversation));
	let current = conversation;
	for (const change of changes) {
		if (change.at < at || change.type === "keep") continue;
		if (change.messageIds !== null && !change.messageIds.some((id) => ids.has(id))) continue;
		if (change.type === "forget") return null;
		current = patchedConversation(current, change.messageIds, change.patch);
	}
	return current;
}

/** `row` after a patch: the very same object when nothing in it changed, null when its text is damaged. */
function patchedRecord(
	row: ConversationRecord,
	change: { at: number; messageIds: readonly string[]; patch: KeptMessagePatch },
): ConversationRecord | null {
	// A newer answer already says so, or the opposite: it holds.
	if (row.at > change.at || !change.messageIds.some((id) => row.messageIds.includes(id))) return row;
	const conversation = parsedConversation(row.body);
	if (!conversation) return null;
	const body = JSON.stringify(patchedConversation(conversation, change.messageIds, change.patch));
	return body === row.body ? row : { ...row, body };
}

/** Whether a batch of changes concerns the kept conversations. The mailbox list says which mailboxes are still open to the user. */
export function changesConversations(change: LocalCopyChange): boolean {
	return (
		change.type === "keep" ||
		change.type === "forget" ||
		change.type === "patch" ||
		(change.type === "put" && change.url === START_MAILBOXES_URL)
	);
}

function openMailboxes(body: unknown): Set<unknown> {
	const mailboxes = (body as { mailboxes?: unknown } | null)?.mailboxes;
	return new Set(Array.isArray(mailboxes) ? mailboxes.map((mailbox: { id?: unknown } | null) => mailbox?.id) : []);
}

type ListRow = { id: string; createdAt?: unknown; threadMessageIds?: unknown };

function listRows(body: unknown): ListRow[] {
	const messages = (body as { messages?: unknown } | null)?.messages;
	return Array.isArray(messages) ? messages.filter((row: ListRow | null) => typeof row?.id === "string") : [];
}

/** The messages a list row stands for: itself and, in conversation view, the others of its conversation there. */
export function rowMessageIds(row: { id: string; threadMessageIds?: unknown }): string[] {
	return [...new Set([row.id, ...(Array.isArray(row.threadMessageIds) ? (row.threadMessageIds as string[]) : [])])];
}

/** The messages `before` listed that `after`, a newer answer for the same address, would list if they were still there. */
function goneIds(before: unknown, after: unknown): string[] {
	const listed = listRows(after);
	const present = new Set(listed.flatMap(rowMessageIds));
	// Lists are newest first: past the end of a full page a message may only have been pushed off it.
	const complete = !(after as { nextCursor?: unknown } | null)?.nextCursor;
	const end = String(listed.at(-1)?.createdAt ?? "");
	return listRows(before).flatMap((row) => {
		const covered = complete || String(row.createdAt) > end || rowMessageIds(row).some((id) => present.has(id));
		return covered ? rowMessageIds(row).filter((id) => !present.has(id)) : [];
	});
}

/** The lists of `before` that `after` no longer keeps: one per address, the latest, and no more than the copy holds. */
export function listsNotIn(
	before: readonly unknown[],
	after: readonly LocalCopyRecord[],
	user: string,
	build: string,
	now: number,
): LocalCopyRecord[] {
	const lists = new Map<string, LocalCopyRecord>();
	for (const record of before) {
		if (!isUsableRecord(record, user, build, now) || localCopyKind(record.url) !== "list") continue;
		lists.delete(record.url);
		lists.set(record.url, record);
	}
	for (const { url } of after) lists.delete(url);
	return [...lists.values()].slice(-LOCAL_COPY_MAX_LISTS);
}

/** Leaving such a view says nothing: a message leaves Unread by being read. */
const PASSING_VIEWS = ["read", "starred", "snoozed"];

/**
 * What the lists in `changes` say has left its place since the lists in `stored` were kept: moved or deleted, perhaps
 * on another device while Kite was not open here. Their conversations go, as after the same action made here.
 */
export function goneFromLists(
	stored: readonly unknown[],
	changes: readonly LocalCopyChange[],
	user: string,
	build: string,
	now: number,
): LocalCopyChange[] {
	const lists = new Map<string, unknown>();
	for (const record of stored) if (isUsableRecord(record, user, build, now)) lists.set(record.url, record.body);
	const gone: LocalCopyChange[] = [];
	for (const change of changes) {
		if (change.type !== "put" || change.user !== user || localCopyKind(change.url) !== "list") continue;
		const params = new URLSearchParams(change.url.split("?")[1]);
		if (PASSING_VIEWS.some((name) => params.has(name))) continue;
		const messageIds = goneIds(lists.get(change.url), change.body);
		if (messageIds.length > 0) gone.push({ type: "forget", messageIds, user, at: change.at });
		lists.set(change.url, change.body);
	}
	return gone;
}

/** Removals noted at most, in characters; past it one note says that everything kept until then goes. */
const FORGOTTEN_MAX_LENGTH = 50_000;

/**
 * The removals `text` notes for `user`. A removal is noted (localStorage, at once) before it is made (IndexedDB, which
 * a closing tab may cut short), so whoever writes or reads the copy next still knows of it.
 */
export function forgottenFrom(text: string | null, user: string): (LocalCopyChange & ForgetChange)[] {
	try {
		const entries = JSON.parse(text ?? "[]") as unknown;
		if (!Array.isArray(entries)) return [];
		return (entries as Partial<LocalCopyChange & ForgetChange>[])
			.filter((entry) => entry?.user === user && typeof entry.at === "number")
			.map(({ at, messageIds }) => ({
				type: "forget",
				user,
				at: at!,
				messageIds: Array.isArray(messageIds) ? messageIds : null,
			}));
	} catch {
		return [];
	}
}

/** The text noting `entries`, or null when there are none. */
export function forgottenText(entries: readonly (LocalCopyChange & ForgetChange)[]): string | null {
	if (entries.length === 0) return null;
	const text = JSON.stringify(entries.map(({ user, at, messageIds }) => ({ user, at, messageIds })));
	if (text.length <= FORGOTTEN_MAX_LENGTH) return text;
	const { user, at } = entries.reduce((latest, entry) => (entry.at > latest.at ? entry : latest));
	return JSON.stringify([{ user, at, messageIds: null }]);
}

/** Newest first, up to the limits on number and size. */
function withinLimits(rows: ConversationRecord[]): ConversationRecord[] {
	let total = 0;
	return rows
		.sort((a, b) => b.at - a.at)
		.slice(0, CONVERSATION_COPY_MAX)
		.filter((row) => (total += row.body.length) <= CONVERSATION_COPY_MAX_TOTAL);
}

/**
 * The conversations the store should hold after `changes`. A row nothing changed is the very same object, so only the
 * others need to be written. Rows of another user, another build or past their age are never carried over.
 */
export function nextConversationRecords(
	stored: readonly unknown[],
	changes: readonly LocalCopyChange[],
	user: string,
	build: string,
	now: number,
): ConversationRecord[] {
	const rows = new Map<string, ConversationRecord>();
	for (const record of stored) if (isUsableConversation(record, user, build, now)) rows.set(record.key, record);
	const remove = (gone: (row: ConversationRecord) => boolean) => {
		for (const [key, row] of [...rows]) if (gone(row)) rows.delete(key);
	};
	for (const change of changes) {
		if (change.user !== user) continue;
		if (change.type === "keep") {
			const key = localCopyKey(user, change.messageId);
			// Another tab may have kept a newer answer while this one waited to be written.
			if ((rows.get(key)?.at ?? 0) > change.at) continue;
			const body = JSON.stringify(change.conversation);
			const messageIds = idsOf(change.conversation);
			// The same conversation kept under another of its messages, holding one that is no longer in it.
			remove(
				(row) =>
					row.at <= change.at &&
					row.messageIds.some((id) => messageIds.includes(id)) &&
					!row.messageIds.every((id) => messageIds.includes(id)),
			);
			// The older answer is no longer what the server says, also when the new one is too long to keep.
			rows.delete(key);
			if (body.length > CONVERSATION_COPY_MAX_LENGTH) continue;
			const messages = [...change.conversation.messages, change.conversation.opened.message];
			const mailboxId = messages.find((message) => message?.id === change.messageId)?.mailboxId ?? null;
			rows.set(key, { key, user, build, at: Math.min(change.at, now), mailboxId, messageIds, body });
		} else if (change.type === "forget") {
			const ids = change.messageIds;
			remove(
				(row) =>
					row.at <= change.at &&
					(ids === null || ids.some((id) => row.messageIds.includes(id) || row.key === localCopyKey(user, id))),
			);
		} else if (change.type === "patch") {
			for (const [key, row] of rows) {
				const patched = patchedRecord(row, change);
				if (patched) rows.set(key, patched);
				else rows.delete(key);
			}
		} else if (change.type === "put" && changesConversations(change)) {
			// A mailbox that is no longer listed is one the user may no longer read.
			const open = openMailboxes(change.body);
			remove((row) => !open.has(row.mailboxId));
		}
	}
	return withinLimits([...rows.values()]);
}
