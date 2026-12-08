import type { ShortcutDefinition } from "@/components/shortcuts/types";
import { NAVIGATION_OPENED_LIMIT } from "@/lib/messages/navigation-utils";
import { t } from "@/lib/i18n/translator";
import type { ReaderDirection } from "./message-detail-navigation-types";

const openedUnreadKey = "kite-navigation-opened-unread";

export function rememberOpenedUnreadMessage(messageId: string) {
	try {
		sessionStorage.setItem(openedUnreadKey, messageId);
	} catch {
		// Navigation remains available when browser storage is disabled.
	}
}

export function takeOpenedUnreadMessage(): string | null {
	try {
		const messageId = sessionStorage.getItem(openedUnreadKey);
		sessionStorage.removeItem(openedUnreadKey);
		return messageId;
	} catch {
		return null;
	}
}

/** Adds a message opened while unread to the visit's list, newest last and at most `NAVIGATION_OPENED_LIMIT` long. */
export function withOpenedUnread(ids: readonly string[], messageId: string): readonly string[] {
	if (ids.includes(messageId)) return ids;
	return [...ids, messageId].slice(-NAVIGATION_OPENED_LIMIT);
}

/** The neighbours request: the folder's parameters (`base`), the open message and the visit's opened unread ones. */
export function navigationRequestPath(base: string, messageId: string, opened: readonly string[]): string {
	const params = new URLSearchParams(base);
	params.set("messageId", messageId);
	if (opened.length) params.set("unread", opened.slice(-NAVIGATION_OPENED_LIMIT).join(","));
	return `/api/messages/navigation?${params.toString()}`;
}

/**
 * The request for the open message's place ("3 of 20"): the one its neighbours were asked with, so both see the same
 * opened ids, counting the open message the way they did (`openUnread`) even when a mark-read has landed since.
 */
export function positionRequestPath(neighboursPath: string, openUnread: boolean): string {
	return `${neighboursPath}&count=1${openUnread ? "&current=unread" : ""}`;
}

/** The reader's j and k, Gmail's keys: j for the older email below in the list, k for the newer one above. */
export function readerNavigationShortcuts(open: (direction: ReaderDirection) => void): ShortcutDefinition[] {
	return [
		{ key: "j", label: t("Older email"), category: "Navigation", action: () => open("older") },
		{ key: "k", label: t("Newer email"), category: "Navigation", action: () => open("newer") },
	];
}
