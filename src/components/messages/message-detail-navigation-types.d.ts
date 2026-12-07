import type { ReactNode } from "react";
import type { MessageNavigationResponse } from "@/app/api/messages/navigation/types";
import type { MessageFolderConfig } from "./types";

export type MessageDetailNavigationProviderProps = {
	children: ReactNode;
	config: MessageFolderConfig;
	/** The message the reader shows, whose neighbours are asked for. */
	messageId?: string;
};

export type MessageDetailNavigationProps = {
	messageId: string;
	unread: boolean;
};

/** Messages this visit opened while unread, for one folder view (`key`), oldest first. */
export type OpenedUnreadMessages = {
	key: string;
	ids: readonly string[];
};

export type MessageDetailNavigationContextValue = {
	/** The message `neighbours` belong to. */
	messageId: string | null;
	/** Null until they are known, or when they cannot be. */
	neighbours: MessageNavigationResponse | null;
	hrefPrefix: string;
	recordUnread: (messageId: string) => void;
};

/** j and the Older button go down the list, k and Newer up. */
export type ReaderDirection = "older" | "newer";
