import { and, count, eq, inArray, ne, notInArray, or } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { messages } from "@/db/schema";
import type { MessageCountRow } from "@/app/api/messages/counts/types";
import { mailboxRowsCondition } from "@/lib/messages/mailbox-scope";
import { DRAFT_STATUS, PRIVATE_STATUSES } from "@/lib/messages/draft-privacy-utils";

/**
 * A grouped row of `loadMessageCountRows`. `othersTemplate` marks another user's templates: the web's counts add
 * them up with the rest (`buildMessageCounts`), while JMAP's Mailbox counts, which show only what the user may see,
 * leave them out.
 */
export type CountRow = MessageCountRow & { othersTemplate?: boolean };

/**
 * The grouped rows the web's counts are added up from (`buildMessageCounts`): every message of the mailboxes but
 * drafts and templates, then this user's own drafts and every template, counted on their own so the main query never
 * reads the author column and keeps grouping straight off `messages_counts_idx`. Shared by `/api/messages/counts`
 * and JMAP's Mailbox counts, so both count alike from one read.
 */
export async function loadMessageCountRows(
	db: AppDatabase,
	mailboxIds: readonly string[],
	userId: string,
): Promise<CountRow[]> {
	const columns = {
		mailboxId: messages.mailboxId,
		folderId: messages.folderId,
		direction: messages.direction,
		status: messages.status,
		read: messages.read,
		starred: messages.starred,
		snoozedUntil: messages.snoozedUntil,
		total: count(),
	};
	// Same column order as messages_counts_idx, so SQLite groups straight off the index.
	const grouping = [
		messages.mailboxId,
		messages.status,
		messages.direction,
		messages.folderId,
		messages.read,
		messages.starred,
		messages.snoozedUntil,
	] as const;
	const inScope = mailboxRowsCondition(mailboxIds, userId);
	const [rows, authored] = await Promise.all([
		db
			.select(columns)
			.from(messages)
			.where(and(inScope, notInArray(messages.status, [...PRIVATE_STATUSES]))!)
			.groupBy(...grouping),
		db
			.select({ ...columns, userId: messages.userId })
			.from(messages)
			.where(
				and(
					inScope,
					inArray(messages.status, [...PRIVATE_STATUSES]),
					or(ne(messages.status, DRAFT_STATUS), eq(messages.userId, userId)),
				) as SQL,
			)
			.groupBy(...grouping, messages.userId),
	]);
	return [
		...rows,
		...authored.map(({ userId: author, ...row }): CountRow => {
			if (row.status !== DRAFT_STATUS && author !== userId) return { ...row, othersTemplate: true };
			return row;
		}),
	];
}
