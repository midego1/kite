import type { FolderCount, Message, MessageFolder } from "@/hooks/types";
import { t } from "@/lib/i18n/translator";
import { neighbourAfterLeaving } from "./left-view-utils";

/** Rows a lane loads at first, and how many more each "Load more" asks for. */
export const LANE_PAGE = 25;
/**
 * The most rows one lane lists; past that the mailbox's own list has the rest (the server's page limit).
 * @public Exercised by the unit tests.
 */
export const LANE_MAX = 100;

/**
 * The one count at the head of a lane: "4 unread" or "All read", and in Drafts and Sent how many there are. Null while
 * the counts are still on their way, so a lane never claims "All read" before it knows.
 */
export function laneHeadCount(folder: MessageFolder, count: FolderCount | null): string | null {
	if (!count) return null;
	if (folder === "drafts") return t("{count, plural, one {# draft} other {# drafts}}", { count: count.total });
	if (folder === "sent") return t("{count} sent", { count: count.total });
	return count.unread > 0 ? t("{count} unread", { count: count.unread }) : t("All read");
}

/**
 * How wide the tab on top of a lane is, in rem: as wide as in the picture for a short name and wider for a longer one,
 * worked out from its length, so nothing is measured while the lanes are drawn. The stylesheet keeps it inside a
 * narrow lane, where the name is cut short.
 */
export function laneTabWidth(name: string): number {
	return Math.min(15, Math.max(9.5, 3 + Array.from(name).length * 0.5));
}

/** How many rows the lane asks for after one more "Load more". */
export function nextLaneLimit(limit: number): number {
	return Math.min(LANE_MAX, limit + LANE_PAGE);
}

/** Whether the lane offers "Load more": the folder holds more than it lists and it may still ask for more. */
export function laneHasMore(shown: number, total: number, limit: number): boolean {
	return shown < total && shown >= limit && limit < LANE_MAX;
}

/**
 * The lane Left (`step` -1) or Right (`step` 1) moves to, in reading order: at either end the focus stays where it is.
 * A lane known to be empty is skipped; one that has not loaded yet (`null`, a lane not yet scrolled into view) is a
 * destination, so it is shown and loads.
 */
export function adjacentLaneIndex(rowCounts: readonly (number | null)[], current: number, step: 1 | -1): number {
	for (let index = current + step; index >= 0 && index < rowCounts.length; index += step) {
		const count = rowCounts[index];
		if (count === null || count > 0) return index;
	}
	return current;
}

/** The row of the next lane that takes the focus: the same position as far as it goes, else its last row. */
export function laneRowFor(position: number, rowCount: number): number {
	return Math.max(0, Math.min(position, rowCount - 1));
}

/** Every message a row stands for: its whole conversation when rows are grouped. */
export function rowMessageIds(row: Pick<Message, "id" | "threadMessageIds">): string[] {
	return row.threadMessageIds ?? [row.id];
}

/**
 * Where the reader goes after the open message leaves (auto-advance): the row after its row in its own lane, else the
 * one before, else nowhere. It never crosses into another lane, which is another mailbox.
 */
export function laneNeighbour(
	lanes: Iterable<readonly Pick<Message, "id" | "threadMessageIds">[]>,
	openId: string,
): string | null {
	for (const rows of lanes) {
		const byId = new Map(rows.map((row) => [row.id, row]));
		const idsOfRow = (rowId: string) => {
			const row = byId.get(rowId);
			return row ? rowMessageIds(row) : [rowId];
		};
		if (!rows.some((row) => idsOfRow(row.id).includes(openId))) continue;
		return neighbourAfterLeaving([...byId.keys()], openId, [], idsOfRow);
	}
	return null;
}
