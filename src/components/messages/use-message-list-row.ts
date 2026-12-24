"use client";

import { useViewHref } from "@/components/mail-search/use-view-href";
import type { MouseEvent } from "react";
import { startCountsChange } from "@/hooks/counts-changes";
import { useSyncedState } from "@/hooks/use-synced-state";
import { LIST_SUMMARIES_PREFERENCE } from "@/components/appearance-preferences";
import { useAppearancePreference } from "@/components/use-appearance-preference";
import { revertCachedMessageRead, setCachedMessageRead } from "@/lib/messages/detail-cache";
import {
	getRowUnreadChange,
	reverseCountsDelta,
	withOpenedRead,
	withReadState,
} from "@/lib/messages/thread-unread-utils";
import { reportListActionError } from "./list-action-toast";
import { rememberOpenedUnreadMessage } from "./message-detail-navigation-utils";
import { toggleMessageStar } from "./message-list-row-actions-utils";
import { useMessageNavigation } from "./message-navigation";
import { isApplePlatform, rowClickModifiers } from "./message-range-selection-utils";
import type { MessageListRowProps, RowMessageAction } from "./types";
import { useOwnReadState } from "./use-own-read-state";
import { getMessageParty, getMessagePreview, isMessageListRowUnread, runBulkMessageAction } from "./utils";

function isPlainClick(event: MouseEvent) {
	return !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

/** A list row's optimistic read and star state, and the actions that change them. */
export function useMessageListRow({
	message,
	config,
	currentAccountName,
	canManage = true,
	onMessageAction,
	onRowClick,
	onOpenedRead,
}: Pick<
	MessageListRowProps,
	"message" | "config" | "currentAccountName" | "canManage" | "onMessageAction" | "onRowClick" | "onOpenedRead"
>) {
	const { read, threadUnread, change: changeRead } = useOwnReadState(message);
	const [starred, setStarred] = useSyncedState(message.starred);
	const [listSummaries] = useAppearancePreference(LIST_SUMMARIES_PREFERENCE);
	const rowMessage = { ...message, read, starred, threadUnread };
	const viewHref = useViewHref();
	const href = viewHref(`${config.hrefPrefix}/${message.id}`);
	const navigation = useMessageNavigation(href, rowMessage);
	const inbound = message.direction === "inbound";
	const hasRowActions = (config.folder === "inbox" || config.folder === "snoozed") && inbound && canManage;

	async function runRowAction(action: RowMessageAction, folderId?: string) {
		const readValue = action === "read" ? true : action === "unread" ? false : null;
		const unreadChange = readValue === null ? null : getRowUnreadChange(rowMessage, readValue);
		// Grouped rows derive their unread styling from the thread count, so it must change with the row.
		const settle = readValue === null ? null : changeRead(withReadState(rowMessage, readValue));
		const landed = startCountsChange(unreadChange);
		try {
			await onMessageAction(message.id, action, folderId);
			settle?.(true);
			landed();
		} catch (error) {
			settle?.(false);
			landed(unreadChange && reverseCountsDelta(unreadChange));
			reportListActionError(error);
		}
	}

	function toggleStar(event: MouseEvent<HTMLButtonElement>) {
		event.preventDefault();
		event.stopPropagation();
		void toggleMessageStar(message.id)
			.then((result) => setStarred(result.starred))
			.catch(reportListActionError);
	}

	function markOpenedRead() {
		rememberOpenedUnreadMessage(message.id);
		// The reader's request starts with this click and may answer before the change lands.
		setCachedMessageRead(message.id, true);
		const opened = withOpenedRead({ read, threadUnread });
		const settle = changeRead(opened);
		// Opening reads this one message, whatever else its conversation row stands for.
		const unreadChange = getRowUnreadChange({ ...message, read, starred, threadMessageIds: undefined }, true);
		const landed = startCountsChange(unreadChange);
		void runBulkMessageAction([message.id], "read", false).then(
			() => {
				landed();
				// Not after a later change of this row's, such as marking it unread again.
				if (settle(true)) onOpenedRead?.(message, opened.threadUnread);
			},
			() => {
				revertCachedMessageRead(message.id);
				settle(false);
				landed(unreadChange && reverseCountsDelta(unreadChange));
			},
		);
	}

	/**
	 * Shift-, Cmd- or Ctrl-click selects the row for the list instead of opening it; any other click is also
	 * reported, so a plain click can become the anchor of the next range. Returns true when the click selected.
	 */
	function selectedByClick(event: MouseEvent<HTMLAnchorElement>) {
		const modifiers = rowClickModifiers(event, isApplePlatform(navigator.platform || navigator.userAgent));
		// A plain click anchors the next range; Alt-click and a Mac context click leave the selection alone.
		if (modifiers || isPlainClick(event)) onRowClick?.(message.id, modifiers);
		if (modifiers) event.preventDefault();
		return modifiers !== null;
	}

	/** The click handler of a row that has no navigation of its own (drafts open in the composer). */
	function onSelectClick(event: MouseEvent<HTMLAnchorElement>) {
		selectedByClick(event);
	}

	function onNavigate(event: MouseEvent<HTMLAnchorElement>) {
		if (selectedByClick(event)) return;
		if (!read && isPlainClick(event)) markOpenedRead();
		navigation.onNavigate(event, !read);
	}

	return {
		rowMessage,
		read,
		starred,
		href,
		navigation,
		unread: isMessageListRowUnread(rowMessage),
		party: getMessageParty(rowMessage, config.folder, currentAccountName),
		preview: getMessagePreview(rowMessage, config.folder),
		line: listSummaries === "summaries" ? message.lineSummary : undefined,
		draggable: config.folder === "inbox" && inbound && canManage,
		starToggle: config.folder === "inbox" && inbound,
		hasRowActions,
		runRowAction,
		toggleStar,
		onNavigate,
		onSelectClick,
		/** Cancels the text selection a Shift-click would start; the row still takes the focus, without scrolling. */
		onMouseDown: (event: MouseEvent<HTMLAnchorElement>) => {
			if (!event.shiftKey) return;
			event.preventDefault();
			event.currentTarget.focus({ preventScroll: true });
		},
	};
}
