import type { MailboxCount, MessageFolder } from "@/hooks/types";
import { mailboxFolderCount, sumMailboxFolderCount } from "@/lib/mailboxes/mailbox-counts-utils";
import { visibleMailboxIds } from "@/lib/mailboxes/scope-utils";
import { laneHeadCount } from "./mailbox-lanes-utils";

/** The id of the tab that shows every mailbox; the others go by their mailbox's id. */
export const ALL_TAB = "all";

/**
 * The tab an arrow, Home or End moves the focus to, or null for any other key. `key` is the logical arrow
 * (`logicalArrowKey`), and the row wraps at both ends, so no tab is more than a few presses away.
 */
export function tabForKey(key: string, current: number, count: number): number | null {
	if (count === 0) return null;
	if (key === "ArrowRight") return (current + 1) % count;
	if (key === "ArrowLeft") return (current - 1 + count) % count;
	if (key === "Home") return 0;
	if (key === "End") return count - 1;
	return null;
}

/**
 * The line under each tab's name, by tab id: what the folder on screen holds there ("7 unread", "All read", "3
 * drafts"). The first tab adds up the mailboxes its view lists. Null while the counts are on their way.
 */
export function tabCounts({
	counts,
	mailboxIds,
	hiddenMailboxIds,
	folder,
}: {
	/** Null while they load. */
	counts: readonly MailboxCount[] | null;
	mailboxIds: readonly string[];
	hiddenMailboxIds: readonly string[];
	folder: MessageFolder;
}): Record<string, string | null> {
	const shown = visibleMailboxIds(mailboxIds, hiddenMailboxIds);
	const lines: Record<string, string | null> = {
		[ALL_TAB]: laneHeadCount(folder, counts && sumMailboxFolderCount(counts, shown, folder)),
	};
	for (const id of mailboxIds) lines[id] = laneHeadCount(folder, counts && mailboxFolderCount(counts, id, folder));
	return lines;
}

/** The widest line a tab keeps room for from the start: three digits, or "All read" where a language needs more for it. */
export function tabRoom(folder: MessageFolder): string {
	const lines = [999, 0].map((count) => laneHeadCount(folder, { total: count, unread: count }) ?? "");
	return lines.join("\n");
}
