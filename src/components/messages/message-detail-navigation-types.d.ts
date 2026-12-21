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
	/** The folder, mailbox scope, view and grouping, as query parameters. */
	base: string;
	/** The request that asks for the message's place; null until the neighbours are known. */
	positionPath: string | null;
	hrefPrefix: string;
	/** The reader has the message on screen, unread or not: an unread one joins the visit's opened unread ones. */
	shown: (messageId: string, unread: boolean) => void;
	/** j and k presses not carried out yet, while they belong to the open message (`liveSteps`). */
	queued: QueuedSteps | null;
	/** Queues a press from the open message. */
	step: (direction: ReaderDirection) => void;
	/** Records that the first queued step was taken from `at` to `target`. */
	tookStep: (at: string, target: string | null) => void;
};

/**
 * Presses waiting for the neighbours of `at`, oldest first. `from` is the message being left while the step to `at`
 * is under way, so a press in between joins the queue instead of stepping from the old message again. The queue lives
 * in the provider, so it outlasts the reader of each message.
 */
export type QueuedSteps = {
	at: string;
	from: string | null;
	directions: readonly ReaderDirection[];
};

/** j and the Older button go down the list, k and Newer up. */
export type ReaderDirection = "older" | "newer";
