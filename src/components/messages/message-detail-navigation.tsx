"use client";

import { useOptionalMailSearch } from "@/components/mail-search/mail-search-context";
import { useViewHref } from "@/components/mail-search/use-view-href";
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { useHotkeys, useShortcuts } from "@/components/shortcuts";
import { authFetch } from "@/lib/auth/client";
import { setMailboxScopeParam } from "@/hooks/utils";
import type { MessageNavigationResponse } from "@/app/api/messages/navigation/types";
import type {
	MessageDetailNavigationContextValue,
	MessageDetailNavigationProps,
	MessageDetailNavigationProviderProps,
	MessageDetailNavigationSnapshot,
	OpenedUnreadMessages,
} from "./message-detail-navigation-types";
import {
	getMessageDetailNavigationState,
	readerNavigationShortcuts,
	takeOpenedUnreadMessage,
} from "./message-detail-navigation-utils";
import { useConversationView } from "./use-conversation-view";
import { useOpenMessageHref } from "./client-message-open";
import { useT } from "@/lib/i18n/use-t";

const NavigationContext = createContext<MessageDetailNavigationContextValue | null>(null);

export function MessageDetailNavigationProvider({ children, config }: MessageDetailNavigationProviderProps) {
	const { mailboxScope, isLoading: mailboxesLoading } = useSelectedMailbox();
	const [conversationView] = useConversationView();
	const grouped = conversationView && config.folder !== "drafts";
	const mailboxId = mailboxScope;
	// The open account view narrows the list, so Newer and Older move between the view's messages only.
	const view = useOptionalMailSearch()?.view ?? null;
	const key = `${config.folder}:${config.folderId ?? ""}:${mailboxId ?? "all"}:${grouped}:${view ?? ""}`;
	const [snapshot, setSnapshot] = useState<MessageDetailNavigationSnapshot>({ key: "", entries: [] });
	const [openedUnread, setOpenedUnread] = useState<OpenedUnreadMessages>({ key: "", ids: new Set() });
	const recordUnread = useCallback(
		(messageId: string) => {
			setOpenedUnread((current) => {
				const ids = new Set(current.key === key ? current.ids : []);
				ids.add(messageId);
				return { key, ids };
			});
		},
		[key],
	);

	useEffect(() => {
		// Taking the id consumes it from sessionStorage, so it cannot happen during render.
		const messageId = takeOpenedUnreadMessage();
		// eslint-disable-next-line react-hooks/set-state-in-effect
		if (messageId) recordUnread(messageId);
	}, [recordUnread]);

	useEffect(() => {
		if (mailboxesLoading) return;
		let cancelled = false;
		const params = new URLSearchParams({ folder: config.folder });
		if (config.folderId) params.set("folderId", config.folderId);
		setMailboxScopeParam(params, mailboxId);
		if (grouped) params.set("group", "thread");
		if (view) params.set("via", view);
		void authFetch(`/api/messages/navigation?${params.toString()}`)
			.then((response) => {
				if (!response.ok) throw new Error("Unable to load message navigation");
				return response.json() as Promise<MessageNavigationResponse>;
			})
			.then((response) => {
				if (!cancelled) setSnapshot({ key, entries: response.messages });
			})
			.catch(() => {
				if (!cancelled) setSnapshot({ key, entries: [] });
			});
		return () => {
			cancelled = true;
		};
	}, [config.folder, config.folderId, grouped, key, mailboxId, mailboxesLoading, view]);

	const unreadIds = openedUnread.key === key ? openedUnread.ids : null;
	const entries =
		snapshot.key === key
			? snapshot.entries.map((entry) => ({ ...entry, unread: entry.unread || !!unreadIds?.has(entry.id) }))
			: [];
	return (
		<NavigationContext.Provider value={{ entries, hrefPrefix: config.hrefPrefix, recordUnread }}>
			{children}
		</NavigationContext.Provider>
	);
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
	const { previousId, nextId } = getMessageDetailNavigationState(context?.entries ?? [], messageId);
	const open = (id: string | null) => {
		if (id && context) openHref(viewHref(`${context.hrefPrefix}/${id}`));
	};
	useHotkeys(
		readerNavigationShortcuts((direction) => open(direction === "older" ? nextId : previousId)),
		{ enabled: shortcutsEnabled && !!context },
	);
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
