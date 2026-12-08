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

/**
 * Whether the list on screen holds a message among its loaded rows (or one a row stands for). The neighbours come
 * from the folder's order without the list's search, Unread only or search by meaning, so a neighbour the list does
 * not show is never opened: an e pressed next would move mail the person never saw. `useOpenRowBridge` publishes it,
 * and Side by side's lanes too, with `neighbourOf`: there the reader goes on within the open message's own lane (the
 * row below it, else above), not to the folder's neighbour, which may be another mailbox's.
 */
type ListedCheck = (messageId: string) => boolean;
type Listed = { has: ListedCheck; neighbourOf?: (openId: string) => string | null };

let listed: Listed | null = null;

/** Publishes the list's check for loaded rows (and the lanes' own neighbour); returns the function that withdraws it. */
export function publishListedMessages(has: ListedCheck, neighbourOf?: Listed["neighbourOf"]): () => void {
	const entry: Listed = { has, neighbourOf };
	listed = entry;
	return () => {
		if (listed === entry) listed = null;
	};
}

/**
 * The message to open once `openId` has left the list from the reader, or null to close the reader: only a
 * neighbour the list itself shows, and only while the open message's neighbours are published (loaded, no j or k
 * waiting).
 */
export function readerAdvanceTarget(openId: string): string | null {
	if (published?.messageId !== openId || !listed) return null;
	if (listed.neighbourOf) return listed.neighbourOf(openId);
	const target = published.target;
	return target && listed.has(target) ? target : null;
}
