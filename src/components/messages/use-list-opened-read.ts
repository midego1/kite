"use client";

import { useLayoutEffect, useRef, type Dispatch, type SetStateAction } from "react";
import type { Message } from "@/hooks/types";

/**
 * Tells the list that an opened row is now read. The row shows that by itself, but the bulk toolbar reads the list's
 * messages and would keep offering "Mark as read" until the next refresh.
 *
 * The row hands over what it shows rather than the list counting down: row actions change a row without telling the
 * list, so the list's own count can be behind.
 */
export function useListOpenedRead(messages: Message[], updateMessages: Dispatch<SetStateAction<Message[]>>) {
	const latest = useRef(messages);
	useLayoutEffect(() => {
		latest.current = messages;
	});
	return (opened: Message, threadUnread: number | undefined) => {
		// A refresh or a bulk change since the click has replaced the row, and knows more than this answer does.
		if (!latest.current.includes(opened)) return;
		updateMessages((current) =>
			current.map((item) => (item === opened ? { ...item, read: true, threadUnread } : item)),
		);
	};
}
