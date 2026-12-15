"use client";

import { useViewHref } from "@/components/mail-search/use-view-href";
import { useEffect, useRef, useState } from "react";
import { leavesList, MESSAGES_LEFT_VIEW_EVENT, type MessagesLeftView } from "./left-view-utils";
import { readerAdvanceTarget } from "./reader-advance";
import { warmReaderThread } from "./reader-thread";
import type { MessageFolderConfig } from "./types";

/**
 * Leaves the open message for its list. The message being left stays suppressed until the
 * pathname changes, whatever happens to the selection or the list meanwhile: its detail must not
 * mount or refetch (a 404 once the message is deleted) while the route is still committing.
 *
 * It also leaves on its own once an action takes the open message out of this list (Trash, a spam report,
 * Archive, a move, Snooze in the Inbox, from the reader, a row, a selection, a drop or the phishing warning): the
 * reader goes back to the empty pane at once rather than when the route has committed, and Undo puts the message
 * back in the list. When the reader's own action moved it, the reader goes on to the next message instead, the one
 * Older would open (else Newer), as Newer and Older already know it (`reader-advance.ts`).
 */
export function useLeaveOpenMessage(
	selectedMessageId: string | undefined,
	config: Pick<MessageFolderConfig, "hrefPrefix" | "folder" | "folderId">,
) {
	const listHref = config.hrefPrefix;
	const viewHref = useViewHref();
	const [leavingMessageId, setLeavingMessageId] = useState<string | null>(null);
	// The latest values for the event listener, and the message already being left, so it is left once.
	const latest = useRef({ selectedMessageId, config, leavingMessageId, viewHref });
	useEffect(() => {
		latest.current = { selectedMessageId, config, leavingMessageId, viewHref };
	});
	useEffect(() => {
		// eslint-disable-next-line react-hooks/set-state-in-effect
		if (leavingMessageId !== null && leavingMessageId !== selectedMessageId) setLeavingMessageId(null);
	}, [leavingMessageId, selectedMessageId]);

	function leave(messageId: string, href: string, nextId: string | null = null) {
		if (latest.current.leavingMessageId === messageId) return;
		latest.current.leavingMessageId = messageId;
		setLeavingMessageId(messageId);
		// The next message starts loading here, as opening it from the list or with j does (useOpenMessageHref).
		if (nextId) warmReaderThread(nextId);
		// Back to the list the message was opened from, or on to the next message of it, inside the account view if
		// that is where it was opened. The folder layout draws the list and the reader from the address, so this is no
		// navigation (useOpenMessageHref); replacing it keeps Back from landing on the message that left.
		window.history.replaceState(null, "", latest.current.viewHref(nextId ? `${href}/${nextId}` : href));
	}

	useEffect(() => {
		function onLeftView(event: Event) {
			const change = (event as CustomEvent<MessagesLeftView>).detail;
			const { selectedMessageId: open, config: list } = latest.current;
			if (!open || !change?.ids.includes(open) || !leavesList(change.kind, list.folder, list.folderId)) return;
			leave(open, list.hrefPrefix, change.fromReader ? readerAdvanceTarget(open) : null);
		}
		window.addEventListener(MESSAGES_LEFT_VIEW_EVENT, onLeftView);
		return () => window.removeEventListener(MESSAGES_LEFT_VIEW_EVENT, onLeftView);
		// `leave` reads everything through `latest`.
	}, []);

	function leaveOpenMessage() {
		if (!selectedMessageId) return;
		leave(selectedMessageId, listHref);
	}
	return { visibleMessageId: selectedMessageId === leavingMessageId ? undefined : selectedMessageId, leaveOpenMessage };
}
