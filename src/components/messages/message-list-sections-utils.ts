import type { Message } from "@/hooks/types";
import { t } from "@/lib/i18n/translator";

export type ListSection = {
	key: "pinned" | "primary" | "all";
	/** Shown over the rows; null for a list without sections. */
	label: string | null;
	messages: Message[];
	/** Shown beside the label; null for Primary, whose total the pager already shows. */
	count: number | null;
};

/**
 * Zero's "Pinned" and "Primary" groups for the Inbox: Kite has no pins, so starred mail on the page is pinned.
 * Without grouping the list is one unlabelled section in its own order; so it is in the glass design (`glass`) with
 * nothing starred on the page, where the classic list says "Primary". The glass list never has a heading over its first
 * email: the starred ones show their star, and only what follows them is named.
 */
export function groupListSections(messages: Message[], grouped: boolean, glass = false): ListSection[] {
	if (!grouped) return [{ key: "all", label: null, messages, count: null }];
	const pinned = messages.filter((message) => message.starred);
	const rest = messages.filter((message) => !message.starred);
	if (pinned.length === 0) return [{ key: "primary", label: glass ? null : t("Primary"), messages: rest, count: null }];
	return [
		{ key: "pinned", label: glass ? null : t("Pinned"), messages: pinned, count: pinned.length },
		{ key: "primary", label: t("Primary"), messages: rest, count: null },
	];
}
