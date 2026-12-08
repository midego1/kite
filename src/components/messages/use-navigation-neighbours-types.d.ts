import type { MessageNavigationResponse } from "@/app/api/messages/navigation/types";

export type NavigationNeighboursInput = {
	/** The folder, mailbox scope, view and grouping, as query parameters. */
	base: string;
	/** False until the mailboxes are known. */
	enabled: boolean;
	/** The open message, if any. */
	messageId: string | null;
	/** Messages this visit opened while unread, oldest first. */
	opened: readonly string[];
	recordUnread: (messageId: string) => void;
};

export type NavigationAnswer = {
	/** The request that was answered. */
	path: string;
	base: string;
	messageId: string;
	/** Whether the request counted the open message among the unread ones. */
	sentUnread: boolean;
	response: MessageNavigationResponse | null;
};
