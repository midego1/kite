import { and, sql } from "drizzle-orm";
import { inJsonArray } from "@/db/chunk-utils";
import { messages } from "@/db/schema";
import { serverSecret } from "@/lib/security/server-secret";
import { listFoldersByMailbox, listJmapMailboxes } from "./access";
import {
	canContinue,
	coalesceChanges,
	headSeq,
	mailboxFingerprint,
	maxChangesArgument,
	ownWritesEnd,
	planMailboxChanges,
	planPage,
	settleEmails,
	settleThreads,
	signMailState,
	verifyMailState,
	windowEnd,
	MAILBOX_COUNT_PROPERTIES,
	type ChangeKind,
	type MailboxHead,
	type MailChangeRow,
	type MailState,
	type ShiftedMailbox,
	type TouchedMailbox,
	type WrittenRow,
} from "./changes-utils";
import { invalidArguments } from "./errors";
import { encodeMailboxRef, SYSTEM_ROLES } from "./ids";
import { inJmapEmailScope } from "./email-scope-utils";
import { isHeldKey, KITE_MAILBOX_COUNT_PROPERTIES, keysOfMailboxes, logKeysFor } from "./kite-utils";
import type { AccessibleMailbox, JmapContext, JmapMethodError } from "./types";

/**
 * The mail change log (migration 0120): states and Email/changes, Thread/changes and Mailbox/changes. The triggers
 * of 0120 write a row for every change of an email, folder, mailbox or sharing into the mailbox it belongs to; an
 * account's state is the newest row of the mailboxes it reads (`headSeq`), with the install's epoch and a fingerprint
 * of those mailboxes. The log design is adapted from Mailflare #154 (commit c9137ca by Hieu Nguyen, AGPL-3.0).
 */

/** Where the account's log stands; null before migration 0120. */
type MailChangeHead = {
	epoch: string;
	mailboxes: AccessibleMailbox[];
	/** Per log key the account reads (its mailboxes, and their held keys with `urn:kite:app`, `logKeysFor`). */
	heads: MailboxHead[];
	fingerprint: string;
	state: MailState;
	/** What states are signed with: the server secret, else the log's own (`mail_change_state.secret`). */
	key: string;
};

function missingTable(error: unknown): boolean {
	return /no such table/i.test(String(error));
}

async function all<Row>(ctx: JmapContext, query: string, ...params: unknown[]): Promise<Row[]> {
	const { results } = await ctx.env.DB.prepare(query)
		.bind(...params)
		.all<Row>();
	return results;
}

/**
 * The epoch and each mailbox's newest and newest pruned row, in one statement: per mailbox two lookups at the end of
 * an index, however long the log.
 */
async function readMailChangeHead(ctx: JmapContext): Promise<MailChangeHead | null> {
	const mailboxes = await listJmapMailboxes(ctx);
	const keys = logKeysFor(
		mailboxes.map((mailbox) => mailbox.id),
		!!ctx.kite,
	);
	let rows: Array<{
		epoch: string;
		secret: string;
		mailboxId: string | null;
		head: number | null;
		floor: number | null;
	}>;
	try {
		rows = await all(
			ctx,
			`SELECT s.epoch AS epoch, s.secret AS secret, j.value AS mailboxId,
				(SELECT max(c.seq) FROM mail_changes c WHERE c.mailbox_id = j.value) AS head,
				(SELECT f.seq FROM mail_change_floors f WHERE f.mailbox_id = j.value) AS floor
			FROM mail_change_state s LEFT JOIN json_each(?) j ON 1 WHERE s.id = 1`,
			JSON.stringify(keys),
		);
	} catch (error) {
		if (missingTable(error)) return null;
		throw error;
	}
	if (rows.length === 0) return null;
	const heads = rows
		.filter((row): row is typeof row & { mailboxId: string } => row.mailboxId !== null)
		.map((row) => ({ mailboxId: row.mailboxId, head: row.head, floor: row.floor }));
	// The held keys are part of it: a state read with urn:kite:app is only continued by a request that names it too.
	const fingerprint = await mailboxFingerprint(ctx.auth.userId, keys);
	const epoch = rows[0].epoch;
	const key = serverSecret(ctx.env) ?? rows[0].secret;
	return { epoch, mailboxes, heads, fingerprint, state: { epoch, seq: headSeq(heads), fingerprint }, key };
}

/** The account's mail state, or null before migration 0120 (the caller answers its revision state then). */
export async function readMailState(ctx: JmapContext): Promise<string | null> {
	const head = await readMailChangeHead(ctx);
	return head ? signMailState(head.key, head.state) : null;
}

/** Log rows a set method reads after its old state, at most; its own writes past them are reported again. */
const WRITTEN_ROWS_READ = 1000;

/**
 * A set method's newState (RFC 8620 §5.3): its old state moved past its own writes (`own`, `<type>:<object id>`, in
 * the log ranges `trackWrite` recorded) and nothing else, so a delivery, or another actor's change to the same email,
 * that lands meanwhile is never folded into it (`ownWritesEnd`). The old state itself when the epoch or the account's
 * mailboxes changed meanwhile, which /changes then refuses or answers in full. Null before migration 0120.
 */
export async function readStateAfterWrites(
	ctx: JmapContext,
	oldState: string,
	own: ReadonlySet<string>,
): Promise<string | null> {
	const head = await readMailChangeHead(ctx);
	if (!head) return null;
	const old = await verifyMailState(head.key, oldState);
	if (!old || old.epoch !== head.epoch || old.fingerprint !== head.fingerprint) return oldState;
	const rows = await all<WrittenRow>(
		ctx,
		`SELECT seq, type, object_id AS objectId, private_to AS privateTo FROM mail_changes
		WHERE mailbox_id IN (SELECT value FROM json_each(?)) AND seq > ? ORDER BY seq LIMIT ${WRITTEN_ROWS_READ}`,
		JSON.stringify(head.heads.map((row) => row.mailboxId)),
		old.seq,
	);
	return signMailState(head.key, {
		...old,
		seq: ownWritesEnd(rows, own, ctx.writes ?? [], ctx.auth.userId, old.seq),
	});
}

/** The log's last row for everyone, or null before migration 0120. */
const LOG_END = "SELECT coalesce(max(seq), 0) AS seq FROM mail_changes";

function missingLog(error: unknown): boolean {
	return /no such table: mail_changes/i.test(String(error));
}

/** The log's end, or null before migration 0120 or when the read fails: a write is then left untracked. */
async function logEnd(ctx: JmapContext): Promise<number | null> {
	try {
		const row = await ctx.env.DB.prepare(LOG_END).first<{ seq: number }>();
		return Number(row?.seq ?? 0);
	} catch (error) {
		if (!missingLog(error)) console.error("jmap.write_tracking_failed", error);
		return null;
	}
}

function recordWrites(ctx: JmapContext, after: number | null, upTo: number | null) {
	if (after !== null && upTo !== null && upTo > after) (ctx.writes ??= []).push([after, upTo]);
}

/**
 * Runs one write of a set method and records the log rows it may have written (`ctx.writes`): those after the log's
 * end before it, up to its end after it. A row another actor wrote in that window is told apart by its object
 * (`ownWritesEnd`); a write of one statement uses `trackStatement`, which leaves no window at all. The bookkeeping
 * never changes the write's outcome: when a read of the log's end fails, the write runs (or its result stands)
 * untracked, so newState stays before its rows and /changes reports them again.
 */
export async function trackWrite<T>(ctx: JmapContext, write: () => Promise<T>): Promise<T> {
	const after = await logEnd(ctx);
	try {
		return await write();
	} finally {
		if (after !== null) recordWrites(ctx, after, await logEnd(ctx));
	}
}

/**
 * One statement of a set method, run in a batch (one transaction) between two reads of the log's end, so the rows
 * between them are exactly the ones it wrote; answers the statement's rows (its `RETURNING`, if any). Before
 * migration 0120 the statement runs alone.
 */
export async function trackStatement<T = Record<string, unknown>>(
	ctx: JmapContext,
	statement: { toSQL(): { sql: string; params: unknown[] } },
): Promise<T[]> {
	const { sql: text, params } = statement.toSQL();
	try {
		const [before, written, after] = await ctx.env.DB.batch<{ seq: number }>([
			ctx.env.DB.prepare(LOG_END),
			ctx.env.DB.prepare(text).bind(...params),
			ctx.env.DB.prepare(LOG_END),
		]);
		recordWrites(ctx, Number(before.results[0]?.seq ?? 0), Number(after.results[0]?.seq ?? 0));
		return (written.results ?? []) as unknown as T[];
	} catch (error) {
		if (!missingLog(error)) throw error;
		const { results } = await ctx.env.DB.prepare(text)
			.bind(...params)
			.all<T>();
		return results ?? [];
	}
}

type FirstRows = Map<string, { firstSeq: number | null; createdAfter: boolean }>;

/**
 * Per mailbox: its first row after `since` that the account reads (rows private to another user, their drafts and
 * mailbox colours, left out), and whether it was created after `since` (its first row in the log is its own creation,
 * after the state).
 */
async function readFirstRows(ctx: JmapContext, since: number, mailboxIds: string[]): Promise<FirstRows> {
	const rows = await all<{ mailboxId: string; firstSeq: number | null; firstEver: number | null; firstRow: string }>(
		ctx,
		`SELECT j.value AS mailboxId,
			(SELECT min(c.seq) FROM mail_changes c WHERE c.mailbox_id = j.value AND c.seq > ?
				AND (c.private_to IS NULL OR c.private_to = ?)) AS firstSeq,
			(SELECT min(c.seq) FROM mail_changes c WHERE c.mailbox_id = j.value) AS firstEver,
			(SELECT c.type || ':' || c.change FROM mail_changes c WHERE c.mailbox_id = j.value ORDER BY c.seq LIMIT 1)
				AS firstRow
		FROM json_each(?) j`,
		since,
		ctx.auth.userId,
		JSON.stringify(mailboxIds),
	);
	return new Map(
		rows.map((row) => [
			row.mailboxId,
			{
				firstSeq: row.firstSeq,
				createdAfter: row.firstRow === "mailbox:created" && row.firstEver !== null && row.firstEver > since,
			},
		]),
	);
}

type Resolved = { head: MailChangeHead; since: MailState; newMailboxes: Set<string> };

function cannotCalculate(description: string): JmapMethodError {
	return { type: "cannotCalculateChanges", description };
}

/**
 * The state a /changes call continues from, or why it cannot: another epoch (a restore), pruned rows after it, a state
 * this install never signed (one from before migration 0120 included), a change in which mailboxes the account reads
 * other than mailboxes created since, or access given to the user after it (`grantedSince`).
 */
async function resolveSince(ctx: JmapContext, sinceState: unknown): Promise<Resolved | JmapMethodError> {
	if (typeof sinceState !== "string") throw invalidArguments("sinceState is required");
	const head = await readMailChangeHead(ctx);
	if (!head) return cannotCalculate("Mail change history is not available yet; fetch again.");
	const since = await verifyMailState(head.key, sinceState);
	if (!since || !canContinue(since, head.epoch, head.heads))
		return cannotCalculate("The state is too old for the change history; fetch again.");
	const ids = head.mailboxes.map((mailbox) => mailbox.id);
	let newMailboxes = new Set<string>();
	if (since.fingerprint !== head.fingerprint) {
		const first = await readFirstRows(ctx, since.seq, ids);
		newMailboxes = new Set(ids.filter((id) => first.get(id)?.createdAfter));
		const keys = head.heads.map((row) => row.mailboxId);
		const added = new Set(keysOfMailboxes(keys, newMailboxes));
		const kept = keys.filter((key) => !added.has(key));
		if ((await mailboxFingerprint(ctx.auth.userId, kept)) !== since.fingerprint)
			return cannotCalculate(MAILBOXES_CHANGED);
	}
	const granted = ids.filter((id) => !newMailboxes.has(id));
	if (await grantedSince(ctx, since.seq, granted)) return cannotCalculate(MAILBOXES_CHANGED);
	return { head, since, newMailboxes };
}

const MAILBOXES_CHANGED = "The mailboxes this account reads changed; fetch again.";

/**
 * Whether the user was given access to one of `mailboxIds` after `since`: a mailbox shared again after it was taken
 * away reads as the same mailboxes, but what changed while the user could not read it is not theirs to learn.
 */
async function grantedSince(ctx: JmapContext, since: number, mailboxIds: string[]): Promise<boolean> {
	if (mailboxIds.length === 0) return false;
	const rows = await all<{ found: number }>(
		ctx,
		`SELECT 1 AS found FROM mail_changes
		WHERE mailbox_id IN (SELECT value FROM json_each(?)) AND seq > ? AND type <> 'email' AND type = 'access'
			AND object_id = ? AND change = 'created'
		LIMIT 1`,
		JSON.stringify(mailboxIds),
		since,
		ctx.auth.userId,
	);
	return rows.length > 0;
}

/**
 * The email rows of one page after `since`: first the end of a window holding at most `limit` rows of each mailbox
 * (`windowEnd`), then that window's rows in order. Rows of another user's draft or template are never read.
 */
async function readEmailPage(ctx: JmapContext, resolved: Resolved, limit: number) {
	const ids = JSON.stringify(resolved.head.heads.map((row) => row.mailboxId));
	const head = resolved.head.state.seq;
	const cuts = await all<{ cut: number | null }>(
		ctx,
		`SELECT (SELECT c.seq FROM mail_changes c WHERE c.mailbox_id = j.value AND c.seq > ? ORDER BY c.seq
			LIMIT 1 OFFSET ?) AS cut FROM json_each(?) j`,
		resolved.since.seq,
		limit - 1,
		ids,
	);
	const end = windowEnd(
		cuts.map((row) => row.cut),
		head,
	);
	const rows = await all<MailChangeRow>(
		ctx,
		`SELECT seq, mailbox_id AS mailboxId, type, object_id AS objectId, thread_id AS threadId, change
		FROM mail_changes
		WHERE mailbox_id IN (SELECT value FROM json_each(?)) AND seq > ? AND seq <= ? AND type = 'email'
			AND (private_to IS NULL OR private_to = ?)
		ORDER BY seq LIMIT ?`,
		ids,
		resolved.since.seq,
		end,
		ctx.auth.userId,
		limit + 1,
	);
	return planPage(rows, limit, end, head);
}

/**
 * Whether `since` still holds after the page was read: pruning or a restore that commits between the first check and
 * the reads would otherwise let an answer move past rows it never saw. Pruning raises a floor in the batch that
 * deletes the rows, so a floor still at or below the state means every row after it was there to be read.
 */
async function stillHolds(ctx: JmapContext, resolved: Resolved): Promise<boolean> {
	const rows = await all<{ epoch: string; floor: number | null }>(
		ctx,
		`SELECT s.epoch AS epoch, (SELECT max(f.seq) FROM mail_change_floors f
			WHERE f.mailbox_id IN (SELECT value FROM json_each(?))) AS floor
		FROM mail_change_state s WHERE s.id = 1`,
		JSON.stringify(resolved.head.heads.map((row) => row.mailboxId)),
	);
	return rows.length === 1 && rows[0].epoch === resolved.head.epoch && (rows[0].floor ?? 0) <= resolved.since.seq;
}

const PRUNED_MEANWHILE = "The change history was pruned while reading; fetch again.";

function limitOf(args: Record<string, unknown>): number {
	const limit = maxChangesArgument(args.maxChanges);
	if (limit === null) throw invalidArguments("maxChanges must be a positive integer");
	return limit;
}

/** Which of `ids` the account can read now, by primary key and the JMAP scope applied in code. */
async function visibleEmails(ctx: JmapContext, head: MailChangeHead, ids: string[]): Promise<Set<string>> {
	if (ids.length === 0) return new Set();
	const rows = await ctx.db
		.select({ id: messages.id, mailboxId: messages.mailboxId, userId: messages.userId, status: messages.status })
		.from(messages)
		.where(inJsonArray(messages.id, ids));
	const scope = {
		viewerId: ctx.auth.userId,
		mailboxIds: new Set(head.mailboxes.map((mailbox) => mailbox.id)),
		ownMailOnly: !ctx.auth.mailboxIds,
		held: !!ctx.kite,
	};
	return new Set(rows.filter((row) => inJmapEmailScope(row, scope)).map((row) => row.id));
}

async function answer(
	ctx: JmapContext,
	args: Record<string, unknown>,
	resolved: Resolved,
	seq: number,
	hasMore: boolean,
) {
	return {
		accountId: ctx.accountId,
		oldState: args.sinceState,
		newState: await signMailState(resolved.head.key, { ...resolved.head.state, seq }),
		hasMoreChanges: hasMore,
	};
}

/** Email/changes (RFC 8621 §4.3, RFC 8620 §5.2). */
export async function mailEmailChanges(ctx: JmapContext, args: Record<string, unknown>) {
	const limit = limitOf(args);
	const resolved = await resolveSince(ctx, args.sinceState);
	if ("type" in resolved) return resolved;
	const page = await readEmailPage(ctx, resolved, limit);
	const lists = coalesceChanges(page.rows.map((row) => ({ id: row.objectId, change: row.change })));
	const visible = await visibleEmails(ctx, resolved.head, [...lists.created, ...lists.updated]);
	if (!(await stillHolds(ctx, resolved))) return cannotCalculate(PRUNED_MEANWHILE);
	return { ...(await answer(ctx, args, resolved, page.seq, page.hasMore)), ...settleEmails(lists, visible) };
}

/** Thread/changes (RFC 8621 §3.2): the threads of the emails that changed, from the same rows as Email/changes. */
export async function mailThreadChanges(ctx: JmapContext, args: Record<string, unknown>) {
	const limit = limitOf(args);
	const resolved = await resolveSince(ctx, args.sinceState);
	if ("type" in resolved) return resolved;
	const page = await readEmailPage(ctx, resolved, limit);
	const threads = [...new Set(page.rows.map((row) => row.threadId ?? row.objectId))];
	const members = await threadMembers(ctx, resolved.head, threads);
	const after = await threadRowsAfter(ctx, resolved, page.seq, threads);
	if (!(await stillHolds(ctx, resolved))) return cannotCalculate(PRUNED_MEANWHILE);
	const lists = settleThreads(page.rows, members, after);
	return { ...(await answer(ctx, args, resolved, page.seq, page.hasMore)), ...lists };
}

/**
 * For each thread, the first row each email has in it after `after`, in the account's mailboxes (rows of another
 * user's draft left out): one range of the thread index per thread. SQLite takes `change` from the row `min(seq)`
 * picked.
 */
async function threadRowsAfter(
	ctx: JmapContext,
	resolved: Resolved,
	after: number,
	threads: string[],
): Promise<Map<string, Map<string, ChangeKind>>> {
	const byThread = new Map<string, Map<string, ChangeKind>>();
	if (threads.length === 0) return byThread;
	const rows = await all<{ thread: string; id: string; first: number; change: ChangeKind }>(
		ctx,
		`SELECT thread_id AS thread, object_id AS id, min(seq) AS first, change FROM mail_changes
		WHERE type = 'email' AND thread_id IN (SELECT value FROM json_each(?)) AND seq > ?
			AND mailbox_id IN (SELECT value FROM json_each(?)) AND (private_to IS NULL OR private_to = ?)
		GROUP BY thread_id, object_id`,
		JSON.stringify(threads),
		after,
		JSON.stringify(resolved.head.heads.map((row) => row.mailboxId)),
		ctx.auth.userId,
	);
	for (const row of rows) {
		const emails = byThread.get(row.thread);
		if (emails) emails.set(row.id, row.change);
		else byThread.set(row.thread, new Map([[row.id, row.change]]));
	}
	return byThread;
}

/** The emails each thread holds that the account can read now, by thread id. */
async function threadMembers(
	ctx: JmapContext,
	head: MailChangeHead,
	threads: string[],
): Promise<Map<string, string[]>> {
	const members = new Map<string, string[]>();
	if (threads.length === 0 || head.mailboxes.length === 0) return members;
	const threadKey = sql<string>`coalesce(${messages.threadId}, ${messages.id})`;
	const rows = await ctx.db
		.select({
			id: messages.id,
			mailboxId: messages.mailboxId,
			userId: messages.userId,
			status: messages.status,
			thread: threadKey,
		})
		.from(messages)
		.where(
			and(
				inJsonArray(
					messages.mailboxId,
					head.mailboxes.map((mailbox) => mailbox.id),
				),
				inJsonArray(threadKey, threads),
			),
		);
	const scope = {
		viewerId: ctx.auth.userId,
		mailboxIds: new Set(head.mailboxes.map((mailbox) => mailbox.id)),
		ownMailOnly: !ctx.auth.mailboxIds,
		held: !!ctx.kite,
	};
	for (const row of rows) {
		if (!inJmapEmailScope(row, scope)) continue;
		const list = members.get(row.thread);
		if (list) list.push(row.id);
		else members.set(row.thread, [row.id]);
	}
	return members;
}

/**
 * The most folder, mailbox and sharing rows one Mailbox/changes page reads, per id it may answer: past this the page
 * ends before the row that does not fit, so a long history is read a page at a time.
 */
const STRUCTURAL_ROWS_PER_ID = 4;

type StructuralLogRow = {
	seq: number;
	mailboxId: string;
	type: MailChangeRow["type"];
	objectId: string;
	change: MailChangeRow["change"];
};

function jmapIdsOf(mailboxId: string, folderIds: readonly string[]) {
	return {
		fixedIds: [
			encodeMailboxRef({ kind: "account", mailboxId }),
			...SYSTEM_ROLES.map((role) => encodeMailboxRef({ kind: "role", mailboxId, role })),
		],
		folderIds: folderIds.map((folderId) => encodeMailboxRef({ kind: "folder", mailboxId, folderId })),
	};
}

/** Mailbox/changes (RFC 8621 §2.2): see `planMailboxChanges`. */
export async function mailMailboxChanges(ctx: JmapContext, args: Record<string, unknown>) {
	const limit = limitOf(args);
	const resolved = await resolveSince(ctx, args.sinceState);
	if ("type" in resolved) return resolved;
	const { head, since } = resolved;
	// Held mail is in no Mailbox's counts, so held keys touch no Mailbox.
	const touchedIds = head.heads
		.filter((row) => (row.head ?? 0) > since.seq && !isHeldKey(row.mailboxId))
		.map((row) => row.mailboxId);
	const readCap = limit * STRUCTURAL_ROWS_PER_ID;
	const [first, folders, read] = await Promise.all([
		touchedIds.length ? readFirstRows(ctx, since.seq, touchedIds) : (new Map() as FirstRows),
		listFoldersByMailbox(ctx, touchedIds),
		touchedIds.length
			? all<StructuralLogRow>(
					ctx,
					`SELECT seq, mailbox_id AS mailboxId, type, object_id AS objectId, change FROM mail_changes
					WHERE mailbox_id IN (SELECT value FROM json_each(?)) AND type <> 'email' AND seq > ? AND seq <= ?
						AND (private_to IS NULL OR private_to = ?)
					ORDER BY seq LIMIT ?`,
					JSON.stringify(touchedIds),
					since.seq,
					head.state.seq,
					ctx.auth.userId,
					readCap + 1,
				)
			: ([] as StructuralLogRow[]),
	]);
	// More rows than one page reads: this page ends before the first row left out.
	const end = read.length > readCap ? read[readCap].seq - 1 : head.state.seq;
	const structural = read.slice(0, readCap);
	const touched: TouchedMailbox[] = touchedIds
		// A mailbox whose only rows since are private to someone else (their draft, their colour) is not touched.
		.filter((mailboxId) => (first.get(mailboxId)?.firstSeq ?? null) !== null)
		.map((mailboxId) => ({
			mailboxId,
			firstSeq: first.get(mailboxId)?.firstSeq ?? head.state.seq,
			created: resolved.newMailboxes.has(mailboxId) || !!first.get(mailboxId)?.createdAfter,
			...jmapIdsOf(
				mailboxId,
				(folders.get(mailboxId) ?? []).map((folder) => folder.id),
			),
		}))
		.filter((mailbox) => mailbox.firstSeq <= end)
		.sort((a, b) => a.firstSeq - b.firstSeq);
	const plan = planMailboxChanges(
		touched,
		structural.map((row) => ({
			...row,
			id:
				row.type === "folder"
					? encodeMailboxRef({ kind: "folder", mailboxId: row.mailboxId, folderId: row.objectId })
					: row.objectId,
		})),
		limit,
		end,
		touched.some((mailbox) => mailbox.created) ? await shiftedMailboxes(ctx, head, touched) : [],
	);
	if (!plan.ok) return cannotCalculate("maxChanges is too small for the changes of one mailbox; fetch again.");
	if (!(await stillHolds(ctx, resolved))) return cannotCalculate(PRUNED_MEANWHILE);
	return {
		...(await answer(ctx, args, resolved, plan.seq, plan.hasMore || plan.seq < head.state.seq)),
		updatedProperties:
			plan.countsOnly && plan.lists.updated.length
				? ctx.kite
					? [...MAILBOX_COUNT_PROPERTIES, ...KITE_MAILBOX_COUNT_PROPERTIES]
					: MAILBOX_COUNT_PROPERTIES
				: null,
		...plan.lists,
	};
}

/**
 * Every mailbox the account reads that is not new, with all its JMAP ids: Mailbox/get numbers `sortOrder` by position,
 * so a new mailbox moves the ones after it.
 */
async function shiftedMailboxes(
	ctx: JmapContext,
	head: MailChangeHead,
	touched: readonly TouchedMailbox[],
): Promise<ShiftedMailbox[]> {
	const created = new Set(touched.filter((mailbox) => mailbox.created).map((mailbox) => mailbox.mailboxId));
	const ids = head.mailboxes.map((mailbox) => mailbox.id).filter((id) => !created.has(id));
	const folders = await listFoldersByMailbox(ctx, ids);
	return ids.map((mailboxId) => {
		const jmap = jmapIdsOf(
			mailboxId,
			(folders.get(mailboxId) ?? []).map((folder) => folder.id),
		);
		return { mailboxId, ids: [...jmap.fixedIds, ...jmap.folderIds] };
	});
}
