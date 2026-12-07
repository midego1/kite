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
};

function countText(unit: CountsLineInput["unit"], count: number): string {
	return unit === "conversations"
		? t("{count, plural, one {# conversation} other {# conversations}}", { count })
		: t("{count, plural, one {# message} other {# messages}}", { count });
}

/** The line under the list's title: "20 conversations, 6 unread. Checked 10:05." */
export function countsLine({ unit, total, unread, loading, checkedAt }: CountsLineInput): string {
	if (loading) return t("Checking for mail…");
	const items = countText(unit, total);
	const counts = unread > 0 ? t("{items}, {count} unread.", { items, count: unread }) : t("{items}.", { items });
	if (checkedAt === null) return counts;
	const time = formatUserDate(new Date(checkedAt), { hour: "2-digit", minute: "2-digit" });
	return `${counts} ${t("Checked {time}.", { time })}`;
}
