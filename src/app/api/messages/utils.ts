import { and, countDistinct, desc, eq, getTableColumns, sql } from "drizzle-orm";
import { messages } from "@/db/schema";
import { conversationKey } from "@/lib/messages/conversation-key";
import { afterCursor } from "@/lib/messages/cursor-sql";
import type { ConversationPage, ConversationPageInput, MessageListColumns } from "./types";

export function getMessageListColumns(): MessageListColumns {
	return Object.fromEntries(
		Object.entries(getTableColumns(messages)).filter(([name]) => name !== "textBody" && name !== "htmlBody"),
	) as MessageListColumns;
}

/**
 * Select one newest matching message per thread before applying pagination. Timestamps are whole seconds, so
 * messages of one thread that arrive within the same second are told apart by insertion order (`rowid`), not by
 * their random ids: the one stored last is the conversation's row. With `columns`, the page's rows come back too,
 * read in the same query as the page itself instead of by their ids afterwards.
 */
export async function loadConversationPage({
	db,
	where,
	offset,
	limit,
	cursor,
	columns,
}: ConversationPageInput): Promise<ConversationPage> {
	const threadKey = conversationKey();
	const ranked = db
		.select({
			id: messages.id,
			createdAt: messages.createdAt,
			position:
				sql<number>`row_number() over (partition by ${threadKey} order by ${messages.createdAt} desc, ${messages}.rowid desc)`.as(
					"position",
				),
		})
		.from(messages)
		.where(where)
		.as("conversation_heads");
	const heads = db
		.select({ id: ranked.id, createdAt: ranked.createdAt })
		.from(ranked)
		.where(
			cursor ? and(eq(ranked.position, 1), afterCursor(ranked.createdAt, ranked.id, cursor)) : eq(ranked.position, 1),
		)
		.orderBy(desc(ranked.createdAt), desc(ranked.id))
		.limit(limit)
		.offset(cursor ? 0 : offset);
	const totalLoad = db
		.select({ total: countDistinct(threadKey) })
		.from(messages)
		.where(where);

	// Always two queries, even for deep pages or threads with many messages.
	if (columns) {
		const page = heads.as("page_heads");
		const [totals, rows] = await Promise.all([
			totalLoad,
			db
				.select(columns)
				.from(messages)
				.innerJoin(page, eq(messages.id, page.id))
				.orderBy(desc(page.createdAt), desc(page.id)),
		]);
		return { ids: rows.map((row) => row.id), rows, total: totals[0]?.total ?? 0 };
	}
	const [totals, headRows] = await Promise.all([totalLoad, heads]);
	return { ids: headRows.map((head) => head.id), total: totals[0]?.total ?? 0 };
}
