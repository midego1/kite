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

export function formatMailState(state: MailState): string {
	return `${state.epoch}-${state.seq}-${state.fingerprint}`;
}

/** A state this log wrote, or null for anything else (the revision states before migration 0120 included). */
export function parseMailState(value: unknown): MailState | null {
	if (typeof value !== "string") return null;
	const match = STATE_PATTERN.exec(value);
	if (!match) return null;
	const seq = Number(match[2]);
	return Number.isSafeInteger(seq) ? { epoch: match[1], seq, fingerprint: match[3] } : null;
}

/** RFC 8620 §5.2: absent means the server chooses; anything but a positive integer is `invalidArguments` (null). */
export function maxChangesArgument(value: unknown): number | null {
	if (value === undefined || value === null) return MAIL_CHANGES_DEFAULT;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) return null;
	return Math.min(value, MAIL_CHANGES_MAX);
}

/** SHA-256 of the sorted mailbox ids, 12 hex characters: equal sets give equal fingerprints. */
export async function mailboxFingerprint(mailboxIds: Iterable<string>): Promise<string> {
	const material = JSON.stringify([...new Set(mailboxIds)].sort());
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

/**
 * Thread changes from the email rows of a window, in order, and the threads' visible messages now (`members`, thread
 * id to email ids). A thread with none is destroyed, unless the window only created messages in it (never seen); one
 * whose every message entered it in the window (created there, or moved there from another thread) is created; the
 * rest are updated.
 */
export function settleThreads(
	rows: ReadonlyArray<Pick<MailChangeRow, "objectId" | "threadId" | "change">>,
	members: ReadonlyMap<string, readonly string[]>,
): ChangeLists {
	const onlyCreated = new Map<string, boolean>();
	const lastThread = new Map<string, string>();
	const entered = new Set<string>();
	for (const row of rows) {
		const thread = row.threadId ?? row.objectId;
		onlyCreated.set(thread, (onlyCreated.get(thread) ?? true) && row.change === "created");
		const previous = lastThread.get(row.objectId);
		if (row.change === "created" || (previous !== undefined && previous !== thread))
			entered.add(`${thread}\n${row.objectId}`);
		lastThread.set(row.objectId, thread);
	}
	const lists: ChangeLists = { created: [], updated: [], destroyed: [] };
	for (const [thread, created] of onlyCreated) {
		const emails = members.get(thread);
		if (!emails?.length) {
			if (!created) lists.destroyed.push(thread);
		} else if (emails.every((id) => entered.has(`${thread}\n${id}`))) lists.created.push(thread);
		else lists.updated.push(thread);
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

/**
 * Mailbox/changes from the Kite mailboxes with log rows after the state (`touched`, in the order they were first
 * touched) and the folder, mailbox and sharing rows of the window (`structural`, folder rows with their JMAP id).
 * Any mail change changes a mailbox's counts, so every JMAP mailbox of a touched Kite mailbox is reported; folder rows
 * add the folders created and destroyed. When that is more than `limit` ids, the page ends just before the first Kite
 * mailbox that does not fit (`ok: false` when not even the first does).
 */
export function planMailboxChanges(
	touched: readonly TouchedMailbox[],
	structural: readonly StructuralRow[],
	limit: number,
	head: number,
): MailboxChangesPlan {
	const build = (count: number, end: number) => {
		const lists: ChangeLists = { created: [], updated: [], destroyed: [] };
		let countsOnly = true;
		for (const mailbox of touched.slice(0, count)) {
			const rows = structural.filter((row) => row.mailboxId === mailbox.mailboxId && row.seq <= end);
			const later = structural.filter((row) => row.mailboxId === mailbox.mailboxId && row.seq > end);
			if (rows.some((row) => row.type === "mailbox" || row.type === "access")) countsOnly = false;
			const folders = coalesceChanges(rows.filter((row) => row.type === "folder"));
			if (rows.some((row) => row.type === "folder" && row.change === "updated" && folders.updated.includes(row.id)))
				countsOnly = false;
			// A folder first created after the end belongs to a later page.
			const createdLater = new Set(
				later.filter((row) => row.type === "folder" && row.change === "created").map((row) => row.id),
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
