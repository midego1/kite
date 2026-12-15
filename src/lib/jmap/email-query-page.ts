import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { messages } from "@/db/schema";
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
 * One message per conversation, the first in the query's own order (`collapseThreads`): the keeper of each thread is
 * numbered 1 by a window over the same filter and order, so the outer query pages over keepers alone.
 */
function keepersCondition(where: SQL, order: SQL[]): SQL {
	const threadKey = sql`coalesce(${messages.threadId}, ${messages.id})`;
	return sql`${messages.id} IN (SELECT id FROM (SELECT ${messages.id} AS id, row_number() OVER (PARTITION BY ${threadKey} ORDER BY ${sql.join(order, sql`, `)}) AS rn FROM ${messages} WHERE ${where}) WHERE rn = 1)`;
}

async function countMatches(ctx: JmapContext, where: SQL): Promise<number> {
	const [row] = await ctx.db.all<{ n: number }>(sql`SELECT count(*) AS n FROM ${messages} WHERE ${where}`);
	return Number(row?.n ?? 0);
}

/** The index of `anchor` in the ordered results, or null when it is not among them. */
async function indexOfAnchor(ctx: JmapContext, where: SQL, order: SQL[], anchor: string): Promise<number | null> {
	const [row] = await ctx.db.all<{ rn: number }>(
		sql`SELECT rn FROM (SELECT ${messages.id} AS id, row_number() OVER (ORDER BY ${sql.join(order, sql`, `)}) AS rn FROM ${messages} WHERE ${where}) WHERE id = ${anchor}`,
	);
	return row ? Number(row.rn) - 1 : null;
}

/**
 * One page of Email/query. The database orders, skips and limits, so a result past the first 10,000 is reachable,
 * `total` counts every match, and a page costs the rows it returns instead of the whole result. The order must end
 * in a unique column (`sortToSql` adds `messages.id`) or a page boundary could repeat or skip a message.
 */
export async function queryEmailPage(ctx: JmapContext, request: EmailPageRequest): Promise<EmailPage> {
	const { order, limit } = request;
	const where = request.collapseThreads
		? sql`(${request.where}) AND ${keepersCondition(request.where, order)}`
		: request.where;

	let position = request.position;
	if (request.anchor) {
		const index = await indexOfAnchor(ctx, where, order, request.anchor);
		if (index === null) return { found: false };
		position = Math.max(index + request.anchorOffset, 0);
	}

	let total: number | undefined;
	if (request.calculateTotal || (!request.anchor && position < 0)) total = await countMatches(ctx, where);
	if (!request.anchor && position < 0) position = Math.max((total ?? 0) + position, 0);

	const ids =
		limit === 0
			? []
			: (
					await ctx.db.all<{ id: string }>(
						sql`SELECT ${messages.id} AS id FROM ${messages} WHERE ${where} ORDER BY ${sql.join(order, sql`, `)} LIMIT ${limit} OFFSET ${position}`,
					)
				).map((row) => row.id);
	return { found: true, position, ids, ...(request.calculateTotal ? { total } : {}) };
}
