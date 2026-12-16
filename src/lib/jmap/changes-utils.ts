/**
 * Pure parts of the mail change log (migration 0120, `changes.ts`): states, paging and folding log rows into JMAP's
 * created, updated and destroyed lists. Adapted from Mailflare #154 (commit c9137ca by Hieu Nguyen, AGPL-3.0).
 */

/** Ids a /changes call answers when the client names no `maxChanges`, and the most it ever answers. */
const MAIL_CHANGES_DEFAULT = 500;
const MAIL_CHANGES_MAX = 2000;

/** Mailbox properties that change with the mail in it; Mailbox/changes names them when nothing else changed. */
export const MAILBOX_COUNT_PROPERTIES = ["totalEmails", "unreadEmails", "totalThreads", "unreadThreads"];

/**
 * A mail state: the install's epoch (a restore gives it a new value), the newest log position of the account's
 * mailboxes, and a fingerprint of which mailboxes those are, so a change in who reads what is never read as a delta.
 */
export type MailState = { epoch: string; seq: number; fingerprint: string };

export type ChangeKind = "created" | "updated" | "destroyed";

/** One log row as the change methods read it. */
export type MailChangeRow = {
	seq: number;
	mailboxId: string;
	type: "email" | "folder" | "mailbox" | "access";
	objectId: string;
	threadId: string | null;
	change: ChangeKind;
};

/** Where one mailbox's log stands: its newest row and the newest row pruning took away (null: none). */
export type MailboxHead = { mailboxId: string; head: number | null; floor: number | null };

export type ChangeLists = { created: string[]; updated: string[]; destroyed: string[] };

const STATE_PATTERN = /^([0-9a-f]{16})-(0|[1-9][0-9]{0,15})-([0-9a-f]{12})$/;

function formatMailState(state: MailState): string {
	return `${state.epoch}-${state.seq}-${state.fingerprint}`;
}

/** The parts of a state's body, or null for anything else (the revision states before migration 0120 included). */
function parseMailState(value: unknown): MailState | null {
	if (typeof value !== "string") return null;
	const match = STATE_PATTERN.exec(value);
	if (!match) return null;
	const seq = Number(match[2]);
	return Number.isSafeInteger(seq) ? { epoch: match[1], seq, fingerprint: match[3] } : null;
}

/** Hex characters of the MAC a state carries (96 bits). */
const STATE_MAC_HEX = 24;

async function stateMac(key: string, body: string): Promise<string> {
	const encoder = new TextEncoder();
	const hmac = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, [
		"sign",
	]);
	const mac = await crypto.subtle.sign("HMAC", hmac, encoder.encode(`kite-mail-state:${body}`));
	return Array.from(new Uint8Array(mac).slice(0, STATE_MAC_HEX / 2), (byte) => byte.toString(16).padStart(2, "0")).join(
		"",
	);
}

/**
 * The state a client is given: `formatMailState` and a MAC over it keyed with a secret the client never sees, so a
 * state it was not given (a lower position with its own fingerprint, to read what changed before it could read a
 * mailbox) is refused.
 */
export async function signMailState(key: string, state: MailState): Promise<string> {
	const body = formatMailState(state);
	return `${body}-${await stateMac(key, body)}`;
}

/** The state `value` names when this install signed it with `key`, else null (`parseMailState` for the rest). */
export async function verifyMailState(key: string, value: unknown): Promise<MailState | null> {
	if (typeof value !== "string") return null;
	const cut = value.lastIndexOf("-");
	const body = value.slice(0, cut);
	const mac = value.slice(cut + 1);
	const state = cut > 0 && mac.length === STATE_MAC_HEX ? parseMailState(body) : null;
	if (!state) return null;
	const expected = await stateMac(key, body);
	let difference = 0;
	for (let index = 0; index < STATE_MAC_HEX; index++) difference |= expected.charCodeAt(index) ^ mac.charCodeAt(index);
	return difference === 0 ? state : null;
}

/** A log row as a set method reads the rows after its old state. */
export type WrittenRow = { seq: number; type: string; objectId: string; privateTo: string | null };

/**
 * The newState of a set method: the position up to which every row after `start` is one of its own writes or a row
 * private to another user (their draft, their mailbox colour), which this account never reads. A row is its own when
 * it names one of its objects (`own`, `<type>:<object id>`) and lies in a range its writes produced (`writes`, each
 * `[after, upTo]` of the log around one write, `trackWrite`): another actor's change to the same email or folder
 * during the call lies outside them. It stops before the first other change, so a client that moves from oldState to
 * newState misses nothing; a write of its own after that change is reported again by /changes, which is harmless.
 */
export function ownWritesEnd(
	rows: readonly WrittenRow[],
	own: ReadonlySet<string>,
	writes: ReadonlyArray<readonly [number, number]>,
	viewerId: string,
	start: number,
): number {
	let end = start;
	for (const row of rows) {
		const othersOnly = row.privateTo !== null && row.privateTo !== viewerId;
		const written = writes.some(([after, upTo]) => row.seq > after && row.seq <= upTo);
		if (!othersOnly && !(written && own.has(`${row.type}:${row.objectId}`))) break;
		end = row.seq;
	}
	return end;
}

/** RFC 8620 §5.2: absent means the server chooses; anything but a positive integer is `invalidArguments` (null). */
export function maxChangesArgument(value: unknown): number | null {
	if (value === undefined || value === null) return MAIL_CHANGES_DEFAULT;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return null;
	return Math.min(value, MAIL_CHANGES_MAX);
}

/**
 * SHA-256 of the user and the sorted mailbox ids, 12 hex characters: equal sets give equal fingerprints, and a state is
 * bound to the user it was issued to, so another user reading the same mailboxes cannot continue from it.
 */
export async function mailboxFingerprint(userId: string, mailboxIds: Iterable<string>): Promise<string> {
	const material = JSON.stringify([userId, ...[...new Set(mailboxIds)].sort()]);
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material));
	return Array.from(new Uint8Array(digest).slice(0, 6), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** `i-` and 16 hex characters of SHA-256 over the identities, sorted by id: equal lists give equal states. */
export async function identityDigest(list: ReadonlyArray<Record<string, unknown>>): Promise<string> {
	const sorted = [...list].sort((a, b) => String(a.id).localeCompare(String(b.id)));
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(sorted)));
	return `i-${Array.from(new Uint8Array(digest).slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * The log position of an account: the newest row of any of its mailboxes, or the newest one pruned, so a mailbox
 * with nothing left in the log keeps the position it had and its state does not change when the log is pruned.
 */
export function headSeq(heads: readonly MailboxHead[]): number {
	return heads.reduce((max, row) => Math.max(max, row.head ?? 0, row.floor ?? 0), 0);
}

/**
 * Whether `since` can be continued from: the same epoch, not ahead of the log, nothing after it pruned from any of
 * the account's mailboxes, and the same mailboxes as then (`sameMailboxes`, which allows for mailboxes created since).
 */
export function canContinue(since: MailState, epoch: string, heads: readonly MailboxHead[]): boolean {
	if (since.epoch !== epoch || since.seq > headSeq(heads)) return false;
	return heads.every((row) => (row.floor ?? 0) <= since.seq);
}

/**
 * The end of one page's window: each mailbox's `limit`-th row after the state (`cuts`, null when it has fewer), the
 * earliest of them, else the head. A window ending there holds at most `limit` rows of any one mailbox, so reading it
 * costs at most mailboxes × `limit` rows however far behind the state is.
 */
export function windowEnd(cuts: readonly (number | null)[], head: number): number {
	return cuts.reduce<number>((end, cut) => (cut === null ? end : Math.min(end, cut)), head);
}

/**
 * One page from the rows of a window (`rows`, in order, at most `limit` + 1 read): the first `limit`, the state they
 * reach and whether more follow.
 */
export function planPage<Row extends { seq: number }>(
	rows: readonly Row[],
	limit: number,
	end: number,
	head: number,
): { rows: Row[]; seq: number; hasMore: boolean } {
	if (rows.length > limit) return { rows: rows.slice(0, limit), seq: rows[limit - 1].seq, hasMore: true };
	return { rows: [...rows], seq: end, hasMore: end < head };
}

/**
 * Folds ordered changes of objects into JMAP's lists: an object created and destroyed in the window is not reported,
 * one created and changed is created, one destroyed and created again is updated.
 */
export function coalesceChanges(rows: ReadonlyArray<{ id: string; change: ChangeKind }>): ChangeLists {
	const created = new Set<string>();
	const updated = new Set<string>();
	const destroyed = new Set<string>();
	for (const { id, change } of rows) {
		if (change === "created") {
			if (destroyed.delete(id)) updated.add(id);
			else created.add(id);
		} else if (change === "updated") {
			if (!created.has(id)) updated.add(id);
		} else if (!created.delete(id)) {
			updated.delete(id);
			destroyed.add(id);
		}
	}
	return { created: [...created], updated: [...updated], destroyed: [...destroyed] };
}

/**
 * Email changes after checking what the account can see now (`visible`): an email it cannot see (Screener mail,
 * moved to a mailbox it does not read, gone since) is destroyed, or not reported when it was created in the window.
 */
export function settleEmails(lists: ChangeLists, visible: ReadonlySet<string>): ChangeLists {
	return {
		created: lists.created.filter((id) => visible.has(id)),
		updated: lists.updated.filter((id) => visible.has(id)),
		destroyed: [...lists.destroyed, ...lists.updated.filter((id) => !visible.has(id))],
	};
}

/** Per thread, the change of each email's first row in that thread after a page (emails without one absent). */
type ThreadRowsAfter = ReadonlyMap<string, ReadonlyMap<string, ChangeKind>>;

/**
 * Thread changes of one page, from its email rows (in order), the threads' visible messages now (`members`, thread id
 * to email ids) and, for the emails with no row in the page, the first row each has in the thread after it (`after`).
 * Every row says where its email was: `created` entered that thread, `destroyed` left it, `updated` stayed (the
 * triggers write a move as both). So an email of the page was in a thread at the page's start when its first row there
 * is not `created`, and at its end when its last row there is not `destroyed`. Any other email was in the thread at
 * both ends when its first row there after the page is not `created` (it can only enter with one), or, being a member
 * now, when it has none. A thread with messages at both ends is updated, only at the end created, only at the start
 * destroyed, so pages read one by one agree with each other.
 */
export function settleThreads(
	rows: ReadonlyArray<Pick<MailChangeRow, "objectId" | "threadId" | "change">>,
	members: ReadonlyMap<string, readonly string[]>,
	after: ThreadRowsAfter = new Map(),
): ChangeLists {
	const first = new Map<string, { thread: string; change: ChangeKind }>();
	const last = new Map<string, { thread: string; change: ChangeKind }>();
	const threads = new Set<string>();
	for (const row of rows) {
		const place = { thread: row.threadId ?? row.objectId, change: row.change };
		threads.add(place.thread);
		if (!first.has(row.objectId)) first.set(row.objectId, place);
		last.set(row.objectId, place);
	}
	const atStart = new Set<string>();
	const atEnd = new Set<string>();
	for (const place of first.values()) if (place.change !== "created") atStart.add(place.thread);
	for (const place of last.values()) if (place.change !== "destroyed") atEnd.add(place.thread);
	for (const thread of threads) {
		const later = after.get(thread) ?? new Map<string, ChangeKind>();
		const held =
			[...later].some(([id, change]) => !first.has(id) && change !== "created") ||
			(members.get(thread) ?? []).some((id) => !first.has(id) && !later.has(id));
		if (held) {
			atStart.add(thread);
			atEnd.add(thread);
		}
	}
	const lists: ChangeLists = { created: [], updated: [], destroyed: [] };
	for (const thread of threads) {
		if (atStart.has(thread) && atEnd.has(thread)) lists.updated.push(thread);
		else if (atEnd.has(thread)) lists.created.push(thread);
		else if (atStart.has(thread)) lists.destroyed.push(thread);
	}
	return lists;
}

/** One Kite mailbox in a Mailbox/changes answer: the JMAP ids its mail and folders stand for. */
export type TouchedMailbox = {
	mailboxId: string;
	/** Its first log row after the state. */
	firstSeq: number;
	/** Created after the state: every JMAP mailbox it stands for is new. */
	created: boolean;
	/** The ids of its whole-mailbox and role mailboxes. */
	fixedIds: readonly string[];
	/** Its folders now, as JMAP ids. */
	folderIds: readonly string[];
};

export type MailboxChangesPlan =
	{ ok: true; lists: ChangeLists; seq: number; hasMore: boolean; countsOnly: boolean } | { ok: false };

type StructuralRow = Pick<MailChangeRow, "seq" | "mailboxId" | "type" | "change"> & { id: string };

/** A Kite mailbox's JMAP ids, reported in full when a new mailbox moves the sort order of the others. */
export type ShiftedMailbox = { mailboxId: string; ids: readonly string[] };

const emptyLists = (): ChangeLists => ({ created: [], updated: [], destroyed: [] });

/** Adds one Kite mailbox's JMAP ids up to `end` to `lists`; false when more than its counts changed. */
function foldMailbox(mailbox: TouchedMailbox, rows: readonly StructuralRow[], end: number, lists: ChangeLists) {
	const upTo = rows.filter((row) => row.seq <= end);
	let countsOnly = !upTo.some((row) => row.type === "mailbox" || row.type === "access");
	const folderRows = upTo.filter((row) => row.type === "folder");
	const folders = coalesceChanges(folderRows);
	const updatedFolders = new Set(folders.updated);
	if (folderRows.some((row) => row.change === "updated" && updatedFolders.has(row.id))) countsOnly = false;
	// A folder first created after the end belongs to a later page.
	const createdLater = new Set(
		rows.filter((row) => row.seq > end && row.type === "folder" && row.change === "created").map((row) => row.id),
	);
	const listed = new Set([...folders.created, ...folders.updated, ...folders.destroyed]);
	const current = mailbox.folderIds.filter((id) => !listed.has(id) && !createdLater.has(id));
	if (mailbox.created) lists.created.push(...mailbox.fixedIds, ...folders.created, ...current);
	else {
		lists.updated.push(...mailbox.fixedIds, ...current);
		lists.created.push(...folders.created);
	}
	lists.updated.push(...folders.updated);
	lists.destroyed.push(...folders.destroyed);
	return countsOnly;
}

/**
 * Mailbox/changes from the Kite mailboxes with log rows after the state (`touched`, in the order they were first
 * touched) and the folder, mailbox and sharing rows of the window (`structural`, folder rows with their JMAP id, in
 * order). Any mail change changes a mailbox's counts, so every JMAP mailbox of a touched Kite mailbox is reported;
 * folder rows add the folders created and destroyed. A new Kite mailbox moves the sort order of the others, so then
 * every other mailbox (`shifted`) is reported too. When that is more than `limit` ids, the page ends just before the
 * first Kite mailbox that does not fit (`ok: false` when not even the first does); nothing touched is an empty page.
 */
export function planMailboxChanges(
	touched: readonly TouchedMailbox[],
	structural: readonly StructuralRow[],
	limit: number,
	head: number,
	shifted: readonly ShiftedMailbox[] = [],
): MailboxChangesPlan {
	if (touched.length === 0) return { ok: true, lists: emptyLists(), seq: head, hasMore: false, countsOnly: true };
	const byMailbox = new Map<string, StructuralRow[]>();
	for (const row of structural) {
		const rows = byMailbox.get(row.mailboxId);
		if (rows) rows.push(row);
		else byMailbox.set(row.mailboxId, [row]);
	}
	const build = (count: number, end: number) => {
		const lists = emptyLists();
		const page = touched.slice(0, count);
		let countsOnly = true;
		for (const mailbox of page)
			if (!foldMailbox(mailbox, byMailbox.get(mailbox.mailboxId) ?? [], end, lists)) countsOnly = false;
		if (page.some((mailbox) => mailbox.created)) {
			countsOnly = false;
			const inPage = new Set(page.map((mailbox) => mailbox.mailboxId));
			for (const other of shifted) if (!inPage.has(other.mailboxId)) lists.updated.push(...other.ids);
		}
		return { lists, countsOnly };
	};
	const size = (lists: ChangeLists) => lists.created.length + lists.updated.length + lists.destroyed.length;
	// A page of the first `count` Kite mailboxes ends just before the next one is first touched.
	const endOf = (count: number) => (count < touched.length ? touched[count].firstSeq - 1 : head);
	let fit = 0;
	while (fit < touched.length && size(build(fit + 1, endOf(fit + 1)).lists) <= limit) fit += 1;
	if (fit === 0) return { ok: false };
	return { ok: true, ...build(fit, endOf(fit)), seq: endOf(fit), hasMore: fit < touched.length };
}
