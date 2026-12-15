import { and, desc, eq, notInArray, or, type SQL } from "drizzle-orm";
import { getDb } from "@/db";
import { messages } from "@/db/schema";
import { messageColumnsWithoutBodies, withStoredBodies } from "@/lib/messages/body-batches";
import { SCREENING_STATUS } from "@/lib/screener/screener-utils";
import { PRIVATE_STATUSES } from "@/lib/messages/draft-privacy-utils";
import { visibleDraftsCondition } from "@/lib/messages/mailbox-scope";

type ThreadMessage = typeof messages.$inferSelect;

/**
 * Statuses the assistant never reads as thread context: spam and trash can be written by anyone, and mail held
 * in the Screener comes from senders the user has not approved yet (upstream Mailflare #225).
 */
const AGENT_THREAD_EXCLUDED_STATUSES = ["spam", "trash", SCREENING_STATUS] as const;

/**
 * The rows of a conversation the assistant may read: the anchor itself, plus every other message that is not
 * spam, trash or held in the Screener and is not a draft or template of someone else. `viewerId` null (background
 * jobs) leaves out every draft and template.
 */
export function agentThreadCondition(anchorId: string, viewerId: string | null): SQL {
	const drafts = viewerId ? visibleDraftsCondition(viewerId) : notInArray(messages.status, [...PRIVATE_STATUSES]);
	return or(eq(messages.id, anchorId), and(notInArray(messages.status, [...AGENT_THREAD_EXCLUDED_STATUSES]), drafts))!;
}

/**
 * The newest `limit` messages of the anchor's conversation in its mailbox that the assistant may read
 * (`agentThreadCondition`), newest first; just the anchor when it has no thread. Shared by `get_thread`, reply
 * drafting and thread summaries so all of them see the same context.
 */
export async function agentThreadRows(
	env: CloudflareEnv,
	input: { mailboxId: string; anchor: ThreadMessage; viewerId: string | null; limit: number },
): Promise<ThreadMessage[]> {
	const { anchor } = input;
	if (!anchor.threadId) return [anchor];
	const db = getDb(env);
	// Bodies in bounded batches: a window of large messages would pass D1's 10 MB-per-query rule in one query.
	return withStoredBodies(
		db,
		await db
			.select(messageColumnsWithoutBodies)
			.from(messages)
			.where(
				and(
					eq(messages.mailboxId, input.mailboxId),
					eq(messages.threadId, anchor.threadId),
					agentThreadCondition(anchor.id, input.viewerId),
				),
			)
			.orderBy(desc(messages.createdAt))
			.limit(input.limit),
	);
}
