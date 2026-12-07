import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import type { NavigationCandidate, NavigationGroup, NavigationNeighbours } from "./navigation-types";
import { navigationPlan } from "./navigation-utils";

type Anchor = { id: string; created_at: number };
/** The visit's opened ids as a subquery of rows (`openedRows`), or null when there are none. */
type Opened = SQL | null;

const NONE: NavigationNeighbours = { previousId: null, nextId: null, openUnread: false };

/** Inbound and not yet read: what makes an entry unread, before the visit's own opened ones. */
const UNREAD_STATE = sql`("messages"."direction" = 'inbound' and "messages"."read" = 0)`;

/**
 * The visit's opened ids as the rows they name that the user may see (`visible`, the mailbox scope), so an id of
 * another user's draft or another mailbox's mail counts for nothing.
 */
const openedRows = (ids: readonly string[], visible: SQL): Opened =>
	ids.length
		? sql`(select "messages"."id" from "messages" where "messages"."id" in (select value from json_each(${JSON.stringify(ids)})) and ${visible})`
		: null;

/** Rows of the conversation of `row` (an alias or a subquery naming its columns), in the same mailbox. */
const sameConversation = (row: { threadId: SQL; id: SQL; mailboxId: SQL }) =>
	sql`coalesce("messages"."thread_id", "messages"."id") = coalesce(${row.threadId}, ${row.id}) and "messages"."mailbox_id" is ${row.mailboxId}`;

const candidate = (alias: string) => ({
	threadId: sql.raw(`${alias}.thread_id`),
	id: sql.raw(`${alias}.id`),
	mailboxId: sql.raw(`${alias}.mailbox_id`),
});

/**
 * Rows ordered by `created_at, id` strictly after (below) or before (above) the anchor, as the list orders them. The
 * outer `<=` (or `>=`) is what lets SQLite walk the folder's date index from the anchor in order, instead of
 * collecting every row on that side and sorting them.
 */
function keyset(bound: NavigationCandidate["bound"], anchor: Anchor): SQL {
	if (!bound) return sql`1`;
	return bound === "below"
		? sql`("messages"."created_at" <= ${anchor.created_at} and ("messages"."created_at" < ${anchor.created_at} or "messages"."id" < ${anchor.id}))`
		: sql`("messages"."created_at" >= ${anchor.created_at} and ("messages"."created_at" > ${anchor.created_at} or "messages"."id" > ${anchor.id}))`;
}

const direction = (order: NavigationCandidate["order"]) => sql.raw(order);

async function firstId(db: AppDatabase, query: SQL): Promise<string | null> {
	const rows = await db.all<{ id: string }>(query);
	return rows[0]?.id ?? null;
}

/** One message per entry: the first message of a group the query is bounded by, in the folder (`where`). */
function flatCandidate(where: SQL, opened: Opened, anchor: Anchor, query: NavigationCandidate): SQL {
	const unread = opened ? sql`(${UNREAD_STATE} or "messages"."id" in ${opened})` : UNREAD_STATE;
	const order = direction(query.order);
	return sql`select "messages"."id" as id from "messages"
		where ${where} and ${query.group === "unread" ? unread : sql`not (${unread})`} and ${keyset(query.bound, anchor)}
		order by "messages"."created_at" ${order}, "messages"."id" ${order} limit 1`;
}

/** Whether the conversation of `row` has an unread message in the folder, or one the visit opened while unread. */
function conversationUnread(where: SQL, opened: Opened, row: ReturnType<typeof candidate>): SQL {
	const state = sql`exists (select 1 from "messages" where ${where} and ${sameConversation(row)} and ${UNREAD_STATE})`;
	if (!opened) return state;
	return sql`(${state} or exists (select 1 from "messages" where "messages"."id" in ${opened} and ${sameConversation(row)}))`;
}

/** How many folder rows a conversation-view walk for an unread entry reads before it looks by the unread mail instead. */
const UNREAD_WALK_ROWS = 200;

/**
 * How a conversation-view query finds its entry. `walk` reads the folder from the anchor in the list's order and
 * stops at the first match: read entries, which are many. `window` does the same for unread entries but reads at most
 * `UNREAD_WALK_ROWS` rows, which finds the next one at once where unread mail is common; `keys` then looks only among
 * the conversations of the folder's unread (or opened) messages, so a few unread ones among thousands of read ones are
 * found without reading the folder through.
 */
type GroupedStrategy = "walk" | "window" | "keys";

/**
 * One entry per conversation, as the list's conversation view has them: the conversation's newest message in the
 * folder (by `created_at`, then the one stored last), ordered by that message.
 */
function groupedCandidate(
	where: SQL,
	opened: Opened,
	anchor: Anchor,
	query: NavigationCandidate,
	strategy: GroupedStrategy,
): SQL {
	const h = candidate("h");
	const unread = conversationUnread(where, opened, h);
	const order = direction(query.order);
	// Narrows the rows to the conversations that have an unread message (or an opened one); the check below decides.
	const unreadKeys = sql` and coalesce("messages"."thread_id", "messages"."id") in (
		select coalesce("messages"."thread_id", "messages"."id") from "messages" where ${where} and ${UNREAD_STATE}
		${opened ? sql`union select coalesce("messages"."thread_id", "messages"."id") from "messages" where "messages"."id" in ${opened}` : sql``}
	)`;
	const window = sql` order by "messages"."created_at" ${order}, "messages"."id" ${order} limit ${UNREAD_WALK_ROWS}`;
	return sql`select h.id as id from (
			select "messages"."id" as id, "messages"."created_at" as created_at, "messages".rowid as r,
				"messages"."thread_id" as thread_id, "messages"."mailbox_id" as mailbox_id
			from "messages"
			where ${where} and ${keyset(query.bound, anchor)}${strategy === "keys" ? unreadKeys : sql``}${strategy === "window" ? window : sql``}
		) as h
		where not exists (
			select 1 from "messages" where ${where} and ${sameConversation(h)}
				and ("messages"."created_at" > h.created_at or ("messages"."created_at" = h.created_at and "messages".rowid > h.r))
		)
		and ${query.group === "unread" ? unread : sql`not (${unread})`}
		order by h.created_at ${order}, h.id ${order} limit 1`;
}

/** The queries that find one candidate, cheapest first: each later one runs only when the ones before found nothing. */
function attempts(where: SQL, opened: Opened, anchor: Anchor, grouped: boolean, query: NavigationCandidate) {
	if (!grouped) return [flatCandidate(where, opened, anchor, query)];
	if (query.group === "read") return [groupedCandidate(where, opened, anchor, query, "walk")];
	return (["window", "keys"] as const).map((strategy) => groupedCandidate(where, opened, anchor, query, strategy));
}

/**
 * The first entry a chain of candidates finds, in order. Every candidate's first query runs at once; a later query
 * of a candidate runs only when its first one found nothing and no candidate before it found an entry.
 */
async function firstOfChain(db: AppDatabase, chain: SQL[][]): Promise<string | null> {
	const first = await Promise.all(chain.map((queries) => firstId(db, queries[0])));
	for (const [index, queries] of chain.entries()) {
		if (first[index]) return first[index];
		for (const query of queries.slice(1)) {
			const id = await firstId(db, query);
			if (id) return id;
		}
	}
	return null;
}

type CurrentRow = { id: string; created_at: number; unread: number };

/** The open message's entry: itself, or in conversation view its conversation's newest message in the folder. */
function currentQuery(where: SQL, opened: Opened, messageId: string, grouped: boolean): SQL {
	if (!grouped) {
		const unread = opened ? sql`(${UNREAD_STATE} or "messages"."id" in ${opened})` : UNREAD_STATE;
		return sql`select "messages"."id" as id, "messages"."created_at" as created_at, (${unread}) as unread
			from "messages" where ${where} and "messages"."id" = ${messageId} limit 1`;
	}
	const open = candidate("open");
	return sql`select "messages"."id" as id, "messages"."created_at" as created_at, ${conversationUnread(where, opened, open)} as unread
		from "messages", (select "messages"."id" as id, "messages"."thread_id" as thread_id, "messages"."mailbox_id" as mailbox_id
			from "messages" where ${where} and "messages"."id" = ${messageId}) as open
		where ${where} and ${sameConversation(open)}
		order by "messages"."created_at" desc, "messages".rowid desc limit 1`;
}

/**
 * The entries before and after the open message in the reader's order (`navigationPlan`), for the folder rows
 * `where` selects. Two round trips whatever the folder's size: the open entry, then the first query of every
 * candidate at once; only in conversation view, when no unread entry lies near the open one, a third looks among the
 * unread conversations. A message outside the folder has no neighbours.
 */
export async function loadNavigationNeighbours({
	db,
	where,
	messageId,
	opened: openedIds,
	visible,
	grouped,
}: {
	db: AppDatabase;
	where: SQL;
	messageId: string;
	opened: readonly string[];
	/** The rows the user may see, whatever the folder (the mailbox scope). */
	visible: SQL;
	grouped: boolean;
}): Promise<NavigationNeighbours> {
	const opened = openedRows(openedIds, visible);
	const [current] = await db.all<CurrentRow>(currentQuery(where, opened, messageId, grouped));
	if (!current) return NONE;
	const anchor: Anchor = { id: current.id, created_at: Number(current.created_at) };
	const group: NavigationGroup = Number(current.unread) ? "unread" : "read";
	const plan = navigationPlan(group);
	const chain = (queries: NavigationCandidate[]) =>
		firstOfChain(
			db,
			queries.map((query) => attempts(where, opened, anchor, grouped, query)),
		);
	const [nextId, previousId] = await Promise.all([chain(plan.next), chain(plan.previous)]);
	return { previousId, nextId, openUnread: group === "unread" };
}
