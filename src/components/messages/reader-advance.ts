"use client";

import { readerAdvanceTargetOf } from "./left-view-utils";

/**
 * Auto-advance: after Archive, Trash, Delete forever, a move or a spam report from the open reader, the reader opens
 * the next message instead of closing (upstream Mailflare #286). The next one is the neighbour Newer and Older
 * already loaded for the open message (`MessageDetailNavigationProvider` publishes it here), so going on costs no
 * request beyond opening that message. Only one folder layout is on screen at a time, so one entry is enough.
 */
type Published = { messageId: string; target: string | null };

let published: Published | null = null;

/** Publishes the open message's loaded neighbours; returns the function that withdraws them. */
export function publishReaderAdvance(
	messageId: string,
	neighbours: { previousId: string | null; nextId: string | null },
): () => void {
	const entry: Published = { messageId, target: readerAdvanceTargetOf(neighbours) };
	published = entry;
	return () => {
		if (published === entry) published = null;
	};
}

/** The message to open once `openId` has left the list from the reader, or null to close the reader. */
export function readerAdvanceTarget(openId: string): string | null {
	return published?.messageId === openId ? published.target : null;
}
