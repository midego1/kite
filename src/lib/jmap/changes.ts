import { and, sql } from "drizzle-orm";
import { inJsonArray } from "@/db/chunk-utils";
import { messages } from "@/db/schema";
import { listFoldersByMailbox, listJmapMailboxes } from "./access";
import {
	canContinue,
	coalesceChanges,
	formatMailState,
	headSeq,
	mailboxFingerprint,
	maxChangesArgument,
	parseMailState,
	planMailboxChanges,
	planPage,
	settleEmails,
	settleThreads,
	windowEnd,
	MAILBOX_COUNT_PROPERTIES,
	type MailboxHead,
	type MailChangeRow,
	type MailState,
	type TouchedMailbox,
} from "./changes-utils";
import { invalidArguments } from "./errors";
import { encodeMailboxRef, SYSTEM_ROLES } from "./ids";
import { inJmapEmailScope } from "./email-scope-utils";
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
	heads: MailboxHead[];
	fingerprint: string;
	state: MailState;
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
	const ids = mailboxes.map((mailbox) => mailbox.id);
	let rows: Array<{ epoch: string; mailboxId: string | null; head: number | null; floor: number | null }>;
	try {
		rows = await all(
			ctx,
			`SELECT s.epoch AS epoch, j.value AS mailboxId,
				(SELECT max(c.seq) FROM mail_changes c WHERE c.mailbox_id = j.value) AS head,
				(SELECT f.seq FROM mail_change_floors f WHERE f.mailbox_id = j.value) AS floor
			FROM mail_change_state s LEFT JOIN json_each(?) j ON 1 WHERE s.id = 1`,
			JSON.stringify(ids),
		);
	} catch (error) {
		if (missingTable(error)) return null;
		throw error;
	}
	if (rows.length === 0) return null;
	const heads = rows
		.filter((row): row is typeof row & { mailboxId: string } => row.mailboxId !== null)
		.map((row) => ({ mailboxId: row.mailboxId, head: row.head, floor: row.floor }));
	const fingerprint = await mailboxFingerprint(ids);
	const epoch = rows[0].epoch;
	return { epoch, mailboxes, heads, fingerprint, state: { epoch, seq: headSeq(heads), fingerprint } };
}

/** The account's mail state, or null before migration 0120 (the caller answers its revision state then). */
export async function readMailState(ctx: JmapContext): Promise<string | null> {
	const head = await readMailChangeHead(ctx);
	return head ? formatMailState(head.state) : null;
}

type FirstRows = Map<string, { firstSeq: number | null; createdAfter: boolean }>;

/**
 * Per mailbox: its first row after `since`, and whether it was created after `since` (its first row in the log is
 * its own creation, after the state).
 */
async function readFirstRows(ctx: JmapContext, since: number, mailboxIds: string[]): Promise<FirstRows> {
	const rows = await all<{ mailboxId: string; firstSeq: number | null; firstEver: number | null; firstRow: string }>(
		ctx,
		`SELECT j.value AS mailboxId,
			(SELECT min(c.seq) FROM mail_changes c WHERE c.mailbox_id = j.value AND c.seq > ?) AS firstSeq,
			(SELECT min(c.seq) FROM mail_changes c WHERE c.mailbox_id = j.value) AS firstEver,
			(SELECT c.type || ':' || c.change FROM mail_changes c WHERE c.mailbox_id = j.value ORDER BY c.seq LIMIT 1)
				AS firstRow
		FROM json_each(?) j`,
		since,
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
 * this log never wrote (one from before migration 0120 included), or a change in which mailboxes the account reads
 * other than mailboxes created since.
 */
async function resolveSince(ctx: JmapContext, sinceState: unknown): Promise<Resolved | JmapMethodError> {
	if (typeof sinceState !== "string") throw invalidArguments("sinceState is required");
	const head = await readMailChangeHead(ctx);
	if (!head) return cannotCalculate("Mail change history is not available yet; fetch again.");
	const since = parseMailState(sinceState);
	if (!since || !canContinue(since, head.epoch, head.heads))
		return cannotCalculate("The state is too old for the change history; fetch again.");
	if (since.fingerprint === head.fingerprint) return { head, since, newMailboxes: new Set() };
	const ids = head.mailboxes.map((mailbox) => mailbox.id);
	const first = await readFirstRows(ctx, since.seq, ids);
	const newMailboxes = new Set(ids.filter((id) => first.get(id)?.createdAfter));
	if ((await mailboxFingerprint(ids.filter((id) => !newMailboxes.has(id)))) !== since.fingerprint)
		return cannotCalculate("The mailboxes this account reads changed; fetch again.");
	return { head, since, newMailboxes };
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
	};
	return new Set(rows.filter((row) => inJmapEmailScope(row, scope)).map((row) => row.id));
}

function answer(ctx: JmapContext, args: Record<string, unknown>, resolved: Resolved, seq: number, hasMore: boolean) {
	return {
		accountId: ctx.accountId,
		oldState: args.sinceState,
		newState: formatMailState({ ...resolved.head.state, seq }),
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
	return { ...answer(ctx, args, resolved, page.seq, page.hasMore), ...settleEmails(lists, visible) };
}

/** Thread/changes (RFC 8621 §3.2): the threads of the emails that changed, from the same rows as Email/changes. */
export async function mailThreadChanges(ctx: JmapContext, args: Record<string, unknown>) {
	const limit = limitOf(args);
	const resolved = await resolveSince(ctx, args.sinceState);
	if ("type" in resolved) return resolved;
	const page = await readEmailPage(ctx, resolved, limit);
	const threads = [...new Set(page.rows.map((row) => row.threadId ?? row.objectId))];
	const members = await threadMembers(ctx, resolved.head, threads);
	return { ...answer(ctx, args, resolved, page.seq, page.hasMore), ...settleThreads(page.rows, members) };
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
	};
	for (const row of rows) {
		if (!inJmapEmailScope(row, scope)) continue;
		members.set(row.thread, [...(members.get(row.thread) ?? []), row.id]);
	}
	return members;
}

/** Mailbox/changes (RFC 8621 §2.2): see `planMailboxChanges`. */
export async function mailMailboxChanges(ctx: JmapContext, args: Record<string, unknown>) {
	const limit = limitOf(args);
	const resolved = await resolveSince(ctx, args.sinceState);
	if ("type" in resolved) return resolved;
	const { head, since } = resolved;
	const touchedHeads = head.heads.filter((row) => (row.head ?? 0) > since.seq);
	const touchedIds = touchedHeads.map((row) => row.mailboxId);
	const [first, folders, structural] = await Promise.all([
		touchedIds.length ? readFirstRows(ctx, since.seq, touchedIds) : (new Map() as FirstRows),
		listFoldersByMailbox(ctx, touchedIds),
		touchedIds.length
			? all<{
					seq: number;
					mailboxId: string;
					type: MailChangeRow["type"];
					objectId: string;
					change: MailChangeRow["change"];
				}>(
					ctx,
					`SELECT seq, mailbox_id AS mailboxId, type, object_id AS objectId, change FROM mail_changes
					WHERE mailbox_id IN (SELECT value FROM json_each(?)) AND type <> 'email' AND seq > ? AND seq <= ?
					ORDER BY seq`,
					JSON.stringify(touchedIds),
					since.seq,
					head.state.seq,
				)
			: [],
	]);
	const touched: TouchedMailbox[] = touchedIds
		.map((mailboxId) => ({
			mailboxId,
			firstSeq: first.get(mailboxId)?.firstSeq ?? head.state.seq,
			created: resolved.newMailboxes.has(mailboxId) || !!first.get(mailboxId)?.createdAfter,
			fixedIds: [
				encodeMailboxRef({ kind: "account", mailboxId }),
				...SYSTEM_ROLES.map((role) => encodeMailboxRef({ kind: "role", mailboxId, role })),
			],
			folderIds: (folders.get(mailboxId) ?? []).map((folder) =>
				encodeMailboxRef({ kind: "folder", mailboxId, folderId: folder.id }),
			),
		}))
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
		head.state.seq,
	);
	if (!plan.ok) return cannotCalculate("maxChanges is too small for the changes of one mailbox; fetch again.");
	return {
		...answer(ctx, args, resolved, plan.seq, plan.hasMore),
		updatedProperties: plan.countsOnly && plan.lists.updated.length ? MAILBOX_COUNT_PROPERTIES : null,
		...plan.lists,
	};
}
