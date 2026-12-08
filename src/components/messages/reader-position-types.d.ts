import type { MessageNavigationPositionResponse, MessageNavigationResponse } from "@/app/api/messages/navigation/types";

export type ReaderPositionProps = {
	/** The message the reader shows. */
	messageId: string;
	/** The folder, mailbox scope, view and grouping, as query parameters. */
	base: string;
	/** Messages this visit opened while unread, oldest first. */
	opened: readonly string[];
	/** The message's Newer and Older; the count waits for them and is asked again with each new answer. */
	neighbours: MessageNavigationResponse | null;
};

export type PositionAnswer = {
	base: string;
	messageId: string;
	response: MessageNavigationPositionResponse | null;
};
