import { t } from "@/lib/i18n/translator";
import { formatUserDate } from "@/lib/time/utils";

export type CountsLineInput = {
	/** What a row of this list stands for. */
	unit: "conversations" | "messages";
	total: number;
	/** The folder's unread count; zero leaves it out. */
	unread: number;
	/** The first page is still on its way. */
	loading: boolean;
	/** When the list on screen was last fetched, in milliseconds. */
	checkedAt: number | null;
	/** The folder being searched; the line then counts matches in it. */
	searchIn?: string;
};

/**
 * The number the counts line shows. The folder's own count counts messages, so it only stands in for the list where a
 * row is one message; a conversation view and a search or filter count what the list itself lists.
 */
export function countedTotal({
	grouped,
	filtered,
	total,
	folderTotal,
}: {
	grouped: boolean;
	filtered: boolean;
	/** The list's own total: conversations when it groups them. */
	total: number;
	folderTotal: number;
}): number {
	return grouped || filtered ? total : folderTotal;
}

function countText(unit: CountsLineInput["unit"], count: number): string {
	return unit === "conversations"
		? t("{count, plural, one {# conversation} other {# conversations}}", { count })
		: t("{count, plural, one {# message} other {# messages}}", { count });
}

/**
 * The line under the list's title: "20 conversations, 6 unread. Checked 10:05.", or "3 conversations in Inbox" for a
 * search.
 */
export function countsLine({ unit, total, unread, loading, checkedAt, searchIn }: CountsLineInput): string {
	if (loading) return t("Checking for mail…");
	const items = countText(unit, total);
	if (searchIn) return t("{items} in {folder}", { items, folder: searchIn });
	const counts = unread > 0 ? t("{items}, {count} unread.", { items, count: unread }) : t("{items}.", { items });
	if (checkedAt === null) return counts;
	const time = formatUserDate(new Date(checkedAt), { hour: "2-digit", minute: "2-digit" });
	return `${counts} ${t("Checked {time}.", { time })}`;
}
