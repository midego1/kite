"use client";

import type { Dispatch, SetStateAction } from "react";
import type { Message } from "@/hooks/types";
import { withOpenedRead } from "@/lib/messages/thread-unread-utils";
import type { SelectedMessage } from "./types";

/**
 * Tells the list that an opened row is now read. The row shows that by itself, but the bulk toolbar reads the list's
 * messages and the selection taken from them, and would keep offering "Mark as read" until the next refresh.
 */
export function useListOpenedRead(
	updateMessages: Dispatch<SetStateAction<Message[]>>,
	setSelectedMessages: Dispatch<SetStateAction<SelectedMessage[]>>,
) {
	return (messageId: string) => {
		updateMessages((current) => current.map((item) => (item.id === messageId ? withOpenedRead(item) : item)));
		setSelectedMessages((current) =>
			current.map((item) => {
				if (item.id !== messageId) return item;
				const opened = withOpenedRead(item);
				// A selected conversation counts as read once none of its messages is unread.
				return { ...opened, read: !opened.threadUnread };
			}),
		);
	};
}
