import { isHiddenDraft } from "@/lib/messages/draft-privacy-utils";
import { SCREENING_STATUS } from "@/lib/screener/screener-utils";

export type JmapEmailScope = {
	viewerId: string;
	/** The mailboxes the key reaches; empty means none, unless `ownMailOnly` applies. */
	mailboxIds: ReadonlySet<string>;
	/** No mailbox is reachable and the key has no mailbox restriction: the user's own mail only. */
	ownMailOnly: boolean;
	/** Mail held in the Screener is readable too: a request that names `urn:kite:app`. */
	held?: boolean;
};

/**
 * The JMAP scope (`scope()` in `emails.ts`) applied to a row already read by its primary key: Email/get selects by
 * id alone (upstream Mailflare #553), because with the scope in its WHERE clause SQLite may pick a `mailbox_id`
 * index and read the whole mailbox to return a few rows, which D1 bills per row. Screener mail (unless `held`) and
 * another user's draft stay invisible, exactly as in the SQL condition.
 */
export function inJmapEmailScope(
	row: { mailboxId: string | null; userId: string; status: string },
	scope: JmapEmailScope,
): boolean {
	if ((row.status === SCREENING_STATUS && !scope.held) || isHiddenDraft(row, scope.viewerId)) return false;
	if (scope.mailboxIds.size) return row.mailboxId !== null && scope.mailboxIds.has(row.mailboxId);
	return scope.ownMailOnly && row.userId === scope.viewerId;
}
