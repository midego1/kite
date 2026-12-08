"use client";

import { useLayoutEffect, useRef, type Dispatch, type SetStateAction } from "react";
import type { Message } from "@/hooks/types";
import { withRowSnapshot } from "./message-range-selection-utils";
import type { SelectedMessage } from "./types";

/**
 * Tells the list that an opened row is now read. The row shows that by itself, but the bulk toolbar reads the list's
 * messages and the selection taken from them, and would keep offering "Mark as read" until the next refresh.
 *
 * The row hands over what it shows rather than the list counting down: row actions change a row without telling the
 * list, so the list's own count can be behind.
 */
export function useListOpenedRead(
	messages: Message[],
	updateMessages: Dispatch<SetStateAction<Message[]>>,
	setSelectedMessages: Dispatch<SetStateAction<SelectedMessage[]>>,
) {
	const latest = useRef(messages);
	useLayoutEffect(() => {
		latest.current = messages;
	});
	return (opened: Message, threadUnread: number | undefined) => {
		const read = { ...opened, read: true, threadUnread };
		const current = latest.current.find((item) => item.id === opened.id);
		// A refresh or a bulk change since the click has replaced the row, and knows more than this answer does.
		const row = current && current !== opened ? current : read;
		// A row that has left the list is not written back: mapping would only make a new array and render it again.
		if (current === opened) updateMessages((items) => items.map((item) => (item === opened ? read : item)));
		setSelectedMessages((selected) => withRowSnapshot(selected, row));
	};
}
