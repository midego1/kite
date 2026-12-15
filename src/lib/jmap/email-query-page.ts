import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { messages } from "@/db/schema";
import { invalidArguments } from "./errors";
import type { JmapContext } from "./types";

/** What Email/query asks of the database once its filter and sort are SQL. */
export type EmailPageRequest = {
	where: SQL;
	order: SQL[];
	collapseThreads: boolean;
	limit: number;
	/** Where to start; negative counts from the end (RFC 8620 §5.5). Ignored when `anchor` is set. */
	position: number;
	anchor?: string;
	anchorOffset: number;
	calculateTotal: boolean;
};

export type EmailPage = { found: false } | { found: true; position: number; ids: string[]; total?: number };

/**
 * An integer argument of a JMAP method (RFC 8620 `Int` or `UnsignedInt`, up to 2^53 − 1), or `fallback` when the
 * client left it out. Anything else is `invalidArguments`, so no value reaches SQL that SQLite would refuse.
 */
export function integerArgument(args: Record<string, unknown>, name: string, fallback: number, min?: number): number {
	const value = args[name];
	if (value === undefined || value === null) return fallback;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || (min !== undefined && value < min))
		throw invalidArguments(`${name} must be ${min === 0 ? "an unsigned" : "an"} integer up to 2^53 - 1`);
	return value;
}

/** A validated integer as an SQL literal: `LIMIT`/`OFFSET` take integers only, and a wide JS number may bind as a real. */
const literal = (value: number): SQL => sql.raw(String(value));

/**
 * What the pages read from. Without `collapseThreads` it is `messages` itself. With it, one pass over the filter
 * numbers every row twice, `rn` within its conversation (1 is the conversation's first message in the query's
 * order, the one that stays) and `pos` overall; the filter is bound once, however many windows read it, so the
 * statement keeps the parameters the plain query has (D1 allows 100).
 */
function source(request: EmailPageRequest): { from: SQL; where: SQL; order: SQL; id: SQL } {
	const order = sql.join(request.order, sql`, `);
	if (!request.collapseThreads) return { from: sql`${messages}`, where: request.where, order, id: sql`${messages.id}` };
	const thread = sql`coalesce(${messages.threadId}, ${messages.id})`;
	return {
		from: sql`(SELECT ${messages.id} AS id, row_number() OVER (PARTITION BY ${thread} ORDER BY ${order}) AS rn, row_number() OVER (ORDER BY ${order}) AS pos FROM ${messages} WHERE ${request.where})`,
		where: sql`rn = 1`,
		order: sql`pos`,
		id: sql`id`,
	};
}

/**
 * One page of Email/query. The database orders, skips and limits, so a result past the first 10,000 is reachable,
 * `total` counts every match, and a page costs the rows it returns instead of the whole result. The order must end
 * in a unique column (`sortToSql` adds `messages.id`) or a page boundary could repeat or skip a message.
 */
export async function queryEmailPage(ctx: JmapContext, request: EmailPageRequest): Promise<EmailPage> {
	const { from, where, order, id } = source(request);

	let position = request.position;
	if (request.anchor) {
		const [row] = await ctx.db.all<{ idx: number }>(
			sql`SELECT idx FROM (SELECT ${id} AS id, row_number() OVER (ORDER BY ${order}) AS idx FROM ${from} WHERE ${where}) WHERE id = ${request.anchor}`,
		);
		if (!row) return { found: false };
		position = Math.min(Math.max(Number(row.idx) - 1 + request.anchorOffset, 0), Number.MAX_SAFE_INTEGER);
	}

	let total: number | undefined;
	if (request.calculateTotal || (!request.anchor && position < 0)) {
		const [row] = await ctx.db.all<{ n: number }>(sql`SELECT count(*) AS n FROM ${from} WHERE ${where}`);
		total = Number(row?.n ?? 0);
	}
	if (!request.anchor && position < 0) position = Math.max((total ?? 0) + position, 0);

	const ids =
		request.limit === 0
			? []
			: (
					await ctx.db.all<{ id: string }>(
						sql`SELECT ${id} AS id FROM ${from} WHERE ${where} ORDER BY ${order} LIMIT ${literal(request.limit)} OFFSET ${literal(position)}`,
					)
				).map((row) => row.id);
	return { found: true, position, ids, ...(request.calculateTotal ? { total } : {}) };
}
