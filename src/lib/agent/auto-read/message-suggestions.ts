import { and, count, eq, inArray } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { queryInChunks } from "@/db/chunk-utils";
import { agentSuggestions } from "@/db/schema/agent-auto-read";
import type { MailboxPermission } from "@/lib/mailboxes/types";
import { rowConversationKey } from "@/lib/messages/conversation-key";
import { groupSuggestionCounts } from "./suggestion-badge-utils";
import type { SuggestionCount } from "./suggestion-types";
import { visibleSuggestionsWhere, type SuggestionVisibility } from "./suggestion-visibility";
import { aiOffMailboxIds } from "../mailbox-ai";

// Conversation rows are keyed per mailbox, as the message list groups them.
type ListRow = { id: string; mailboxId: string | null; threadId: string | null };

/**
 * Open suggestion counts for the rows of a message list, in one grouped query over every message the
 * rows stand for. Only rows in mailboxes where the user has full access and AI is on get any, and kinds owned by a
 * module that is off for the user, or reviewer-only kinds someone else reviews, are left out. Returns the field to
 * spread into each row: `{ agentSuggestions }`, or nothing.
 */
export async function loadRowSuggestions(
	db: AppDatabase,
	mailboxes: readonly { id: string; permission: MailboxPermission }[],
	rows: readonly ListRow[],
	threadMessageIds: ReadonlyMap<string, string[]>,
	visibility: SuggestionVisibility | null = null,
	/** `aiOffMailboxIds` of the full-access mailboxes when the caller reads it already (`readListAgentSettings`). */
	aiOff?: ReadonlySet<string> | Promise<ReadonlySet<string>>,
): Promise<(rowId: string) => { agentSuggestions?: SuggestionCount[] }> {
	const candidates = mailboxes.filter((mailbox) => mailbox.permission === "full_access").map(({ id }) => id);
	const candidateSet = new Set(candidates);
	const memberIds = (row: ListRow) => threadMessageIds.get(rowConversationKey(row)) ?? [row.id];
	// The suggestions of every full-access row are read next to the "No AI for this mailbox" switches, and the
	// mailboxes with it on are left out of the answer below, as they were left out of the read before.
	const messageIds = Array.from(
		new Set(rows.filter((row) => row.mailboxId && candidateSet.has(row.mailboxId)).flatMap(memberIds)),
	);
	const [off, counts] = await Promise.all([
		aiOff ?? aiOffMailboxIds(db, candidates),
		queryInChunks(messageIds, (chunk) =>
			db
				.select({
					messageId: agentSuggestions.messageId,
					mailboxId: agentSuggestions.mailboxId,
					kind: agentSuggestions.kind,
					count: count(),
				})
				.from(agentSuggestions)
				.where(
					and(
						eq(agentSuggestions.status, "open"),
						inArray(agentSuggestions.messageId, chunk),
						visibleSuggestionsWhere(visibility),
					),
				)
				.groupBy(agentSuggestions.messageId, agentSuggestions.mailboxId, agentSuggestions.kind),
		),
	]);
	// No AI for this mailbox: no badges, also for a suggestion stored while the switch was being turned on.
	const fullAccess = new Set(candidates.filter((id) => !off.has(id)));
	const members = rows
		.filter((row) => row.mailboxId && fullAccess.has(row.mailboxId))
		.map((row) => ({ id: row.id, messageIds: memberIds(row) }));
	const byRow = groupSuggestionCounts(
		counts.filter((row) => fullAccess.has(row.mailboxId)),
		members,
	);
	return (rowId) => {
		const agentSuggestions = byRow.get(rowId);
		return agentSuggestions ? { agentSuggestions } : {};
	};
}
