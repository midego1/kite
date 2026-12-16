import { and, count, eq, ne } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { messages } from "@/db/schema";
import type { MessageCountRow } from "@/app/api/messages/counts/types";
import { mailboxRowsCondition } from "@/lib/messages/mailbox-scope";
import { DRAFT_STATUS } from "@/lib/messages/draft-privacy-utils";

/**
 * The grouped rows the web's counts are added up from (`buildMessageCounts`): every message of the mailboxes but
 * drafts, and this user's own drafts, counted on their own so the main query never reads the author column and keeps
 * grouping straight off `messages_counts_idx`. Shared by `/api/messages/counts` and JMAP's `kite:unreadEmails`, so
 * both count alike.
 */
export async function loadMessageCountRows(
	db: AppDatabase,
	mailboxIds: readonly string[],
	userId: string,
): Promise<MessageCountRow[]> {
	const grouped = (where: SQL) =>
		db
			.select({
				mailboxId: messages.mailboxId,
				folderId: messages.folderId,
				direction: messages.direction,
				status: messages.status,
				read: messages.read,
				starred: messages.starred,
				snoozedUntil: messages.snoozedUntil,
				total: count(),
			})
			.from(messages)
			.where(where)
			// Same column order as messages_counts_idx, so SQLite groups straight off the index.
			.groupBy(
				messages.mailboxId,
				messages.status,
				messages.direction,
				messages.folderId,
				messages.read,
				messages.starred,
				messages.snoozedUntil,
			);
	const inScope = mailboxRowsCondition(mailboxIds, userId);
	const [rows, drafts] = await Promise.all([
		grouped(and(inScope, ne(messages.status, DRAFT_STATUS))!),
		grouped(and(inScope, eq(messages.status, DRAFT_STATUS), eq(messages.userId, userId))!),
	]);
	return [...rows, ...drafts];
}
