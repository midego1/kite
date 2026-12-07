"use client";

import { useOptionalMailSearch } from "@/components/mail-search/mail-search-context";
import { useViewHref } from "@/components/mail-search/use-view-href";
import { createContext, useCallback, useContext, useEffect, useEffectEvent, useMemo, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { useHotkeys, useShortcuts } from "@/components/shortcuts";
import { setMailboxScopeParam } from "@/hooks/utils";
import type {
	MessageDetailNavigationContextValue,
	MessageDetailNavigationProps,
	MessageDetailNavigationProviderProps,
	OpenedUnreadMessages,
	ReaderDirection,
} from "./message-detail-navigation-types";
import { readerNavigationShortcuts, withOpenedUnread } from "./message-detail-navigation-utils";
import { useNavigationNeighbours } from "./use-navigation-neighbours";
import { useConversationView } from "./use-conversation-view";
import { useOpenMessageHref } from "./client-message-open";
import { useT } from "@/lib/i18n/use-t";

const NavigationContext = createContext<MessageDetailNavigationContextValue | null>(null);
const NO_IDS: readonly string[] = [];

export function MessageDetailNavigationProvider({ children, config, messageId }: MessageDetailNavigationProviderProps) {
	const { mailboxScope, isLoading: mailboxesLoading } = useSelectedMailbox();
	const [conversationView] = useConversationView();
	const grouped = conversationView && config.folder !== "drafts";
	// The open account view narrows the list, so Newer and Older move between the view's messages only.
	const view = useOptionalMailSearch()?.view ?? null;
	const base = useMemo(() => {
		const params = new URLSearchParams({ folder: config.folder });
		if (config.folderId) params.set("folderId", config.folderId);
		setMailboxScopeParam(params, mailboxScope);
		if (grouped) params.set("group", "thread");
		if (view) params.set("via", view);
		return params.toString();
	}, [config.folder, config.folderId, grouped, mailboxScope, view]);
	const [openedUnread, setOpenedUnread] = useState<OpenedUnreadMessages>({ key: "", ids: [] });
	const opened = openedUnread.key === base ? openedUnread.ids : NO_IDS;
	const recordUnread = useCallback(
		(id: string) => {
			setOpenedUnread((current) => {
				const ids = current.key === base ? current.ids : NO_IDS;
				const next = withOpenedUnread(ids, id);
				return next === ids && current.key === base ? current : { key: base, ids: next };
			});
		},
		[base],
	);
	const neighbours = useNavigationNeighbours({
		base,
		enabled: !mailboxesLoading,
		messageId: messageId ?? null,
		opened,
		recordUnread,
	});
	const value = useMemo(
		() => ({ messageId: messageId ?? null, neighbours, hrefPrefix: config.hrefPrefix, recordUnread }),
		[config.hrefPrefix, messageId, neighbours, recordUnread],
	);
	return <NavigationContext.Provider value={value}>{children}</NavigationContext.Provider>;
}

/** The list the open message was opened from, or null outside a folder layout. */
export function useMessageListHref(): string | null {
	return useContext(NavigationContext)?.hrefPrefix ?? null;
}

export function MessageDetailNavigation({ messageId, unread }: MessageDetailNavigationProps) {
	const t = useT();
	const context = useContext(NavigationContext);
	const openHref = useOpenMessageHref();
	const viewHref = useViewHref();
	const { shortcutsEnabled } = useShortcuts();
	useEffect(() => {
		if (unread) context?.recordUnread(messageId);
	}, [context?.recordUnread, messageId, unread]);
	const neighbours = context?.messageId === messageId ? context.neighbours : null;
	const previousId = neighbours?.previousId ?? null;
	const nextId = neighbours?.nextId ?? null;
	const open = (id: string | null) => {
		if (id && context) openHref(viewHref(`${context.hrefPrefix}/${id}`));
	};
	// A key pressed before the neighbours are known is kept and carried out once they are.
	const [pending, setPending] = useState<ReaderDirection | null>(null);
	const go = (direction: ReaderDirection) => {
		if (!neighbours) setPending(direction);
		else open(direction === "older" ? nextId : previousId);
	};
	const goWhenKnown = useEffectEvent((direction: ReaderDirection) => go(direction));
	useEffect(() => {
		if (!pending || !neighbours) return;
		// eslint-disable-next-line react-hooks/set-state-in-effect
		setPending(null);
		goWhenKnown(pending);
	}, [neighbours, pending]);
	useHotkeys(readerNavigationShortcuts(go), { enabled: shortcutsEnabled && !!context });
	if (!context) return null;

	return (
		<div className="flex shrink-0 items-center gap-1 text-neutral-500">
			<Tooltip label={shortcutsEnabled ? t("Newer email (k)") : t("Newer email")}>
				<Button
					type="button"
					variant="ghost"
					size="roundedSM"
					aria-label={t("Newer email")}
					disabled={!previousId}
					onClick={() => open(previousId)}
				>
					<ChevronLeft size={18} className="rtl:-scale-x-100" />
				</Button>
			</Tooltip>
			<Tooltip label={shortcutsEnabled ? t("Older email (j)") : t("Older email")}>
				<Button
					type="button"
					variant="ghost"
					size="roundedSM"
					aria-label={t("Older email")}
					disabled={!nextId}
					onClick={() => open(nextId)}
				>
					<ChevronRight size={18} className="rtl:-scale-x-100" />
				</Button>
			</Tooltip>
		</div>
	);
}
