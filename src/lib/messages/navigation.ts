import { and, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { mailboxScopeCondition, visibleDraftsCondition } from "./mailbox-scope";
import type {
	NavigationCandidate,
	NavigationGroup,
	NavigationNeighbours,
	NavigationPosition,
	NavigationRequest,
} from "./navigation-types";
import { navigationPlan } from "./navigation-utils";

type Anchor = { id: string; created_at: number };
/** The visit's opened ids (the `"opened"` rows), or null when there are none. */
type Opened = SQL | null;

/**
 * The folder's rows. With several mailboxes in scope, a mailbox list bound as one JSON value keeps SQLite from walking
 * any mailbox's date index in order: every query would read the whole folder and sort it. So each neighbour query then
 * runs once per mailbox (`mb.value`) over `perMailbox`, the folder's rows in any mailbox, and the best answer wins.
 */
type Folder = { where: SQL; mailboxes: { ids: string; perMailbox: SQL } | null };

/**
 * The rows a statement reads, each named once at its top (`withRows`), so the folder's condition, which can hold a
 * dozen values (Sent's statuses, an account view's addresses), is bound once however often the statement reads the
 * folder; D1 refuses a statement with more than 100 bound values. The common table expressions are not
 * materialized: SQLite reads them like views, through the same indexes as the plain table. `here` is what each read
 * adds: nothing with one mailbox, the mailbox `mb.value` with several.
 */
type Rows = { here: SQL };

/** The folder's rows, read as `"messages"`. */
const FOLDER = sql.raw(`"folder" as "messages"`);

const NONE: NavigationNeighbours = { previousId: null, nextId: null, openUnread: false };

/** Inbound and not yet read: what makes an entry unread, before the visit's own opened ones. */
const UNREAD_STATE = sql`("messages"."direction" = 'inbound' and "messages"."read" = 0)`;

/** The visit's opened ids, as the `"opened"` rows `withRows` names. */
const OPENED = sql`(select "id" from "opened")`;

/**
 * The folder's rows read through the conversation index, as `"messages"`. Without table statistics (D1 keeps none
 * unless asked) SQLite can prefer an index on the folder's columns for a conversation's rows, which reads the whole
 * folder for every entry the query looks at; a conversation's rows are few, and this index finds them in any folder.
 */
const CONVERSATION_ROWS = sql.raw(`"conversation" as "messages"`);

const CONVERSATION_INDEX = "messages_mailbox_thread_key_idx";

/**
 * Whether this isolate found the conversation index missing: it comes with migration 0047, and an install whose
 * schema is that far behind its code (deploys never apply migrations) reads without the hint, slower without table
 * statistics but correct, until the isolate is replaced after the migrations are applied.
 */
let conversationIndexMissing = false;

/** Whether the error, or one it wraps (Drizzle wraps the driver's), is SQLite's for the missing index. */
function isMissingConversationIndex(error: unknown): boolean {
	for (let cause = error; cause instanceof Error; cause = cause.cause)
		if (cause.message.includes(`no such index: ${CONVERSATION_INDEX}`)) return true;
	return false;
}

/**
 * `body` with the rows it reads named once: the folder (`base`), the folder through the conversation index (only in
 * conversation view) and the visit's opened ids that the user may see (`visible`, the mailbox scope), so an id of
 * another user's draft or another mailbox's mail counts for nothing.
 */
function withRows(
	base: SQL,
	{ conversations, opened, visible }: { conversations: boolean; opened: readonly string[]; visible: SQL },
	body: SQL,
): SQL {
	const columns = sql.raw(`"messages".*, "messages".rowid as "row"`);
	const tables = [sql`"folder" as not materialized (select ${columns} from "messages" where ${base})`];
	if (conversations) {
		const hint = sql.raw(conversationIndexMissing ? "" : `indexed by "${CONVERSATION_INDEX}"`);
		tables.push(sql`"conversation" as not materialized (select ${columns} from "messages" ${hint} where ${base})`);
	}
	if (opened.length)
		tables.push(
			sql`"opened" as (select "messages"."id" as "id" from "messages" where "messages"."id" in (select value from json_each(${JSON.stringify(opened)})) and ${visible})`,
		);
	return sql`with ${sql.join(tables, sql`, `)} ${body}`;
}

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
 * collecting every row on that side and sorting them. Without a bound, every row but the anchor: a message is never
 * its own neighbour, even when it was read (or marked unread) between the open entry's query and this one.
 */
function keyset(bound: NavigationCandidate["bound"], anchor: Anchor): SQL {
	if (!bound) return sql`"messages"."id" <> ${anchor.id}`;
	return bound === "below"
		? sql`("messages"."created_at" <= ${anchor.created_at} and ("messages"."created_at" < ${anchor.created_at} or "messages"."id" < ${anchor.id}))`
		: sql`("messages"."created_at" >= ${anchor.created_at} and ("messages"."created_at" > ${anchor.created_at} or "messages"."id" > ${anchor.id}))`;
}

const direction = (order: NavigationCandidate["order"]) => sql.raw(order);

async function firstId(db: AppDatabase, query: SQL): Promise<string | null> {
	const rows = await db.all<{ id: string }>(query);
	return rows[0]?.id ?? null;
}

/** One message per entry: the first message of a group the query is bounded by, in the folder. */
function flatCandidate({ here }: Rows, opened: Opened, anchor: Anchor, query: NavigationCandidate): SQL {
	const unread = opened ? sql`(${UNREAD_STATE} or "messages"."id" in ${opened})` : UNREAD_STATE;
	const order = direction(query.order);
	return sql`select "messages"."id" as id from ${FOLDER}
		where ${here} and ${query.group === "unread" ? unread : sql`not (${unread})`} and ${keyset(query.bound, anchor)}
		order by "messages"."created_at" ${order}, "messages"."id" ${order} limit 1`;
}

/** Whether the conversation of `row` has an unread message in the folder, or one the visit opened while unread. */
function conversationUnread(opened: Opened, row: ReturnType<typeof candidate>): SQL {
	const state = sql`exists (select 1 from ${CONVERSATION_ROWS} where ${sameConversation(row)} and ${UNREAD_STATE})`;
	if (!opened) return state;
	return sql`(${state} or exists (select 1 from "messages" where "messages"."id" in ${opened} and ${sameConversation(row)}))`;
}

/** How many folder rows a conversation-view walk for an unread entry reads before it looks by the unread mail instead. */
const UNREAD_WALK_ROWS = 200;
const WALK_LIMIT = sql.raw(String(UNREAD_WALK_ROWS));

/**
 * How a conversation-view query finds its entry. `walk` reads the folder from the anchor in the list's order and
 * stops at the first match: read entries, which are many. `window` does the same for unread entries but reads at most
 * `UNREAD_WALK_ROWS` rows, which finds the next one at once where unread mail is common; `keys` looks only among the
 * conversations of the folder's unread (or opened) messages, so a few unread ones among thousands of read ones are
 * found without reading the folder through (`groupedUnread` combines the two).
 */
type GroupedStrategy = "walk" | "window" | "keys";

/**
 * One entry per conversation, as the list's conversation view has them: the conversation's newest message in the
 * folder (by `created_at`, then the one stored last), ordered by that message.
 */
function groupedCandidate(
	{ here }: Rows,
	opened: Opened,
	anchor: Anchor,
	query: NavigationCandidate,
	strategy: GroupedStrategy,
): SQL {
	const h = candidate("h");
	const unread = conversationUnread(opened, h);
	const order = direction(query.order);
	// Narrows the rows to the conversations that have an unread message (or an opened one); the check below decides.
	const unreadKeys = sql` and coalesce("messages"."thread_id", "messages"."id") in (
		select coalesce("messages"."thread_id", "messages"."id") from ${FOLDER} where ${here} and ${UNREAD_STATE}
		${opened ? sql`union select coalesce("messages"."thread_id", "messages"."id") from "messages" where "messages"."id" in ${opened}` : sql``}
	)`;
	const window = sql` order by "messages"."created_at" ${order}, "messages"."id" ${order} limit ${WALK_LIMIT}`;
	const entry = sql`select h.id as id from (
			select "messages"."id" as id, "messages"."created_at" as created_at, "messages"."row" as r,
				"messages"."thread_id" as thread_id, "messages"."mailbox_id" as mailbox_id
			from ${FOLDER}
			where ${here} and ${keyset(query.bound, anchor)}${strategy === "keys" ? unreadKeys : sql``}${strategy === "window" ? window : sql``}
		) as h
		where not exists (
			select 1 from ${CONVERSATION_ROWS} where ${sameConversation(h)}
				and ("messages"."created_at" > h.created_at or ("messages"."created_at" = h.created_at and "messages"."row" > h.r))
		)
		and ${query.group === "unread" ? unread : sql`not (${unread})`}
		order by h.created_at ${order}, h.id ${order} limit 1`;
	return entry;
}

/**
 * An unread conversation-view entry: the window first, and the unread conversations only when the window found none
 * and was full (with fewer rows beyond the anchor than the window holds, the window read them all, and the set of
 * unread conversations, most of the folder where most mail is unread, is never built). `coalesce` and `case` make
 * SQLite run them in that order; as plain conditions it would build the set to drive the query first. One statement,
 * so with several mailboxes each mailbox settles its own fallback before the mailboxes' answers are compared.
 */
function groupedUnread(rows: Rows, opened: Opened, anchor: Anchor, query: NavigationCandidate): SQL {
	const order = direction(query.order);
	const beyondWindow = sql`(select count(*) from (select 1 from ${FOLDER} where ${rows.here} and ${keyset(query.bound, anchor)}
		order by "messages"."created_at" ${order}, "messages"."id" ${order} limit ${WALK_LIMIT}))`;
	return sql`select coalesce(
		(${groupedCandidate(rows, opened, anchor, query, "window")}),
		case when ${beyondWindow} = ${WALK_LIMIT} then (${groupedCandidate(rows, opened, anchor, query, "keys")}) end
	) as id`;
}

/**
 * A candidate query over every mailbox in scope: the query runs once per mailbox, each walking that mailbox's own
 * date index from the anchor, and the first of their answers in the query's order is the entry. A conversation never
 * spans mailboxes, so each mailbox's entries are the folder's entries in that mailbox.
 */
function acrossMailboxes(folder: Folder, build: (rows: Rows) => SQL, order: NavigationCandidate["order"]): SQL {
	if (!folder.mailboxes) return build({ here: sql`1` });
	return sql`select "entry"."id" as id from json_each(${folder.mailboxes.ids}) as mb
		join "messages" as "entry" on "entry"."id" = (${build({ here: sql`"messages"."mailbox_id" = mb.value` })})
		order by "entry"."created_at" ${direction(order)}, "entry"."id" ${direction(order)} limit 1`;
}

type Scope = { folder: Folder; opened: readonly string[]; visible: SQL; grouped: boolean };

/** The query that finds one candidate. */
function candidateQuery(scope: Scope, anchor: Anchor, query: NavigationCandidate) {
	const { folder, grouped } = scope;
	const opened = scope.opened.length ? OPENED : null;
	const body = acrossMailboxes(
		folder,
		(rows) =>
			!grouped
				? flatCandidate(rows, opened, anchor, query)
				: query.group === "read"
					? groupedCandidate(rows, opened, anchor, query, "walk")
					: groupedUnread(rows, opened, anchor, query),
		query.order,
	);
	const base = folder.mailboxes?.perMailbox ?? folder.where;
	return withRows(base, { conversations: grouped, opened: scope.opened, visible: scope.visible }, body);
}

type ChainLink = { query: SQL; deferred: boolean };

/**
 * The first entry a chain of candidates finds, in order. The candidates' queries run at once, except a deferred one,
 * which runs only when every candidate before it found nothing: a conversation-view unread candidate that is not the
 * first, whose lookup among the unread conversations is the one costly query (O(unread)) and usually not needed.
 */
async function firstOfChain(db: AppDatabase, chain: ChainLink[]): Promise<string | null> {
	const found = await Promise.all(chain.map((link) => (link.deferred ? null : firstId(db, link.query))));
	for (const [index, link] of chain.entries()) {
		const id = link.deferred ? await firstId(db, link.query) : found[index];
		if (id) return id;
	}
	return null;
}

type CurrentRow = { id: string; created_at: number; unread: number };

/**
 * The open message's entry: itself, or in conversation view its conversation's newest message in the folder. Its rows
 * are the folder in every mailbox in scope (`folder.where`), so a message outside the scope has no entry.
 */
function currentQuery(scope: Scope, messageId: string): SQL {
	const opened = scope.opened.length ? OPENED : null;
	const rows = { conversations: scope.grouped, opened: scope.opened, visible: scope.visible };
	if (!scope.grouped) {
		const unread = opened ? sql`(${UNREAD_STATE} or "messages"."id" in ${opened})` : UNREAD_STATE;
		return withRows(
			scope.folder.where,
			rows,
			sql`select "messages"."id" as id, "messages"."created_at" as created_at, (${unread}) as unread
				from ${FOLDER} where "messages"."id" = ${messageId} limit 1`,
		);
	}
	const open = candidate("open");
	return withRows(
		scope.folder.where,
		rows,
		sql`select "messages"."id" as id, "messages"."created_at" as created_at, ${conversationUnread(opened, open)} as unread
			from ${CONVERSATION_ROWS}, (select "messages"."id" as id, "messages"."thread_id" as thread_id, "messages"."mailbox_id" as mailbox_id
				from ${FOLDER} where "messages"."id" = ${messageId}) as open
			where ${sameConversation(open)}
			order by "messages"."created_at" desc, "messages"."row" desc limit 1`,
	);
}

/** Runs a lookup, once more without the conversation index hint when the schema lacks that index. */
async function withIndexFallback<T>(lookup: () => Promise<T>): Promise<T> {
	try {
		return await lookup();
	} catch (error) {
		// Every request that ran with the hint retries once, so one started before another found the index missing
		// does not fail; the retry has no hint, so it cannot fail this way again.
		if (!isMissingConversationIndex(error)) throw error;
		conversationIndexMissing = true;
		return lookup();
	}
}

/** The request's rows and scope, and the open message's entry in them (undefined outside the folder). */
async function openEntry({ db, rows, mailboxIds, userId, messageId, opened, grouped }: NavigationRequest) {
	const visible = mailboxScopeCondition(mailboxIds, userId);
	const where = and(visible, rows)!;
	const folder: Folder = {
		where,
		mailboxes:
			mailboxIds.length > 1
				? {
						ids: JSON.stringify(mailboxIds),
						perMailbox: and(visibleDraftsCondition(userId), rows)!,
					}
				: null,
	};
	const scope: Scope = { folder, opened, visible, grouped };
	const [current] = await db.all<CurrentRow>(currentQuery(scope, messageId));
	if (!current) return null;
	const anchor: Anchor = { id: current.id, created_at: Number(current.created_at) };
	const group: NavigationGroup = Number(current.unread) ? "unread" : "read";
	return { scope, anchor, group };
}

/**
 * The entries before and after the open message in the reader's order (`navigationPlan`), for the folder rows
 * `rows` selects. Two round trips whatever the folder's size: the open entry, then the candidates' queries at once;
 * only for the newest read entry in conversation view, a third looks for the oldest unread one. A message outside the
 * folder has no neighbours.
 */
export function loadNavigationNeighbours(request: NavigationRequest): Promise<NavigationNeighbours> {
	return withIndexFallback(() => neighbours(request));
}

async function neighbours(request: NavigationRequest): Promise<NavigationNeighbours> {
	const { db, grouped } = request;
	const open = await openEntry(request);
	if (!open) return NONE;
	const { scope, anchor, group } = open;
	const plan = navigationPlan(group);
	const chain = (queries: NavigationCandidate[]) =>
		firstOfChain(
			db,
			queries.map((query, index) => ({
				query: candidateQuery(scope, anchor, query),
				deferred: index > 0 && grouped && query.group === "unread",
			})),
		);
	const [nextId, previousId] = await Promise.all([chain(plan.next), chain(plan.previous)]);
	return { previousId, nextId, openUnread: group === "unread" };
}

/**
 * Every entry of the folder as `at` (its date), `head` (its id, where `at` is the open entry's date: only then does
 * the id decide the order), `unread` and `open`, with the same entries and unread rule as the neighbour queries. A
 * conversation's entry is its newest message, the one stored last on a tie.
 */
function entries({ opened, grouped }: Scope, anchor: Anchor): SQL {
	const isOpen = sql`"messages"."id" = ${anchor.id}`;
	if (!grouped) {
		const unread = opened.length ? sql`(${UNREAD_STATE} or "messages"."id" in ${OPENED})` : UNREAD_STATE;
		return sql`select "messages"."created_at" as at, "messages"."id" as head, ${unread} as unread, ${isOpen} as open
			from ${FOLDER}`;
	}
	const key = sql`coalesce("messages"."thread_id", "messages"."id")`;
	const mailbox = sql`coalesce("messages"."mailbox_id", '')`;
	const unread = opened.length
		? sql`(${UNREAD_STATE} or (${mailbox}, ${key}) in (select ${mailbox}, ${key} from "messages" where "messages"."id" in ${OPENED}))`
		: UNREAD_STATE;
	// The rowid, padded to sort as text, picks the last stored of the rows with that date; the id follows it. The
	// grouping terms are written so no index can serve them: SQLite would otherwise walk the whole mailbox's
	// conversation index to group Sent, Archived or Trash, however few of its rows the folder holds.
	return sql`select max("messages"."created_at") as at,
			substr(max(case when "messages"."created_at" = ${anchor.created_at} then printf('%020d', "messages"."row") || "messages"."id" end), 21) as head,
			max(${unread}) as unread, max(${isOpen}) as open
		from ${FOLDER}
		group by +"messages"."mailbox_id", ${key} || ''`;
}

type PositionRow = {
	total: number;
	open: number | null;
	unread_others: number | null;
	unread_above: number | null;
	read_above: number | null;
};

/**
 * One pass over the folder's entries: how many there are, and how many come before the open one. It searches the
 * folder's own indexes, as the list's total does, so no new index is needed. Several mailboxes are counted together:
 * a count has no order to keep, and a conversation never spans mailboxes.
 */
function positionQuery(scope: Scope, anchor: Anchor): SQL {
	const above = sql`(e.at > ${anchor.created_at} or (e.at = ${anchor.created_at} and e.head > ${anchor.id}))`;
	return withRows(
		scope.folder.where,
		{ conversations: false, opened: scope.opened, visible: scope.visible },
		sql`select count(*) as total, sum(e.open) as open,
				sum(not e.open and e.unread) as unread_others,
				sum(not e.open and e.unread and ${above}) as unread_above,
				sum(not e.open and not e.unread and ${above}) as read_above
			from (${entries(scope, anchor)}) as e`,
	);
}

const NOWHERE: NavigationPosition = { position: null, total: null, openUnread: false };

/**
 * Where the open message stands in the reader's order (every unread entry, then every read one, each newest first)
 * and how many entries there are: the order Newer and Older walk, so the first has nothing newer and the last
 * nothing older. It reads the whole folder, so the reader asks for it after the message is on screen.
 */
export function loadNavigationPosition(request: NavigationRequest): Promise<NavigationPosition> {
	return withIndexFallback(async () => {
		const open = await openEntry(request);
		if (!open) return NOWHERE;
		const [row] = await request.db.all<PositionRow>(positionQuery(open.scope, open.anchor));
		// Moved out of the folder between the two queries.
		if (!row || !Number(row.open)) return NOWHERE;
		// Read since its neighbours were found: it keeps the group they were found in.
		const openUnread = request.countOpenUnread || open.group === "unread";
		const before = openUnread ? Number(row.unread_above) : Number(row.unread_others) + Number(row.read_above);
		return { position: before + 1, total: Number(row.total), openUnread };
	});
}
