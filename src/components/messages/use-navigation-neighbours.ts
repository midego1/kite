"use client";

import { useEffect, useEffectEvent, useState } from "react";
import { authFetch, getClientSessionKey } from "@/lib/auth/client";
import type { MessageNavigationResponse } from "@/app/api/messages/navigation/types";
import type { NavigationAnswer, NavigationNeighboursInput } from "./use-navigation-neighbours-types";
import { navigationRequestPath, takeOpenedUnreadMessage } from "./message-detail-navigation-utils";

/** Changes come in bursts (a move, then its counts); the neighbours are asked again once they settle. */
const REFRESH_DEBOUNCE_MS = 300;

/**
 * The open message's Newer and Older entries, asked for as soon as it opens (beside its own request) and again after
 * mail changes. The answer names only those two, never the folder. Messages opened while unread during this visit
 * keep their place among the unread ones (`opened`), so reading one does not move it while the reader steps through.
 */
export function useNavigationNeighbours({
	base,
	enabled,
	messageId,
	opened,
	recordUnread,
}: NavigationNeighboursInput): MessageNavigationResponse | null {
	const [answer, setAnswer] = useState<NavigationAnswer | null>(null);
	const [refresh, setRefresh] = useState(0);
	// The open message itself is not part of the request's identity: it joins `opened` when the reader sees it was
	// unread, and the answer already counted it so unless the server had seen it read first (handled below).
	const others = opened.filter((id) => id !== messageId).join(",");
	const openKnownUnread = !!messageId && opened.includes(messageId);
	const isOpenKnownUnread = useEffectEvent(() => openKnownUnread);
	const rememberUnread = useEffectEvent((id: string) => recordUnread(id));

	useEffect(() => {
		if (!enabled || !messageId) return;
		let cancelled = false;
		// A row opened from the list while unread says so through the session, before the reader has loaded it.
		const clickedUnread = takeOpenedUnreadMessage() === messageId;
		if (clickedUnread) rememberUnread(messageId);
		const openUnread = clickedUnread || isOpenKnownUnread();
		const ids = others ? others.split(",") : [];
		const path = navigationRequestPath(base, messageId, openUnread ? [...ids, messageId] : ids);
		const sessionKey = getClientSessionKey();
		void authFetch(path)
			.then((response) => {
				if (!response.ok) throw new Error("Unable to load message navigation");
				return response.json() as Promise<MessageNavigationResponse>;
			})
			.then((response) => {
				if (cancelled || getClientSessionKey() !== sessionKey) return;
				setAnswer({ base, messageId, sentUnread: openUnread, response });
			})
			.catch(() => {
				if (!cancelled) setAnswer({ base, messageId, sentUnread: openUnread, response: null });
			});
		return () => {
			cancelled = true;
		};
	}, [base, enabled, messageId, others, refresh]);

	// The reader saw the open message unread, but the answer came from a server that had already counted it read (the
	// mark-read won the race): ask once more with it among the unread ones.
	const current = answer?.base === base && answer.messageId === messageId ? answer : null;
	const stale = !!current?.response && openKnownUnread && !current.sentUnread && !current.response.openUnread;
	useEffect(() => {
		// eslint-disable-next-line react-hooks/set-state-in-effect
		if (stale) setRefresh((value) => value + 1);
	}, [stale]);

	useEffect(() => {
		if (!enabled || !messageId) return;
		let timer: number | null = null;
		// A change while the tab is hidden is asked about when it is shown again: the revision check that reported it
		// has already moved on, so no second event will come.
		let missed = false;
		const refreshNow = () => {
			if (document.visibilityState !== "visible") missed = true;
			else setRefresh((value) => value + 1);
		};
		const onMessagesChanged = (event: Event) => {
			// Reading the open message moves nothing: it already keeps its place among the unread ones.
			const readIds = (event as CustomEvent<{ readIds?: string[] } | null>).detail?.readIds;
			if (readIds?.length && readIds.every((id) => id === messageId)) return;
			if (timer) window.clearTimeout(timer);
			timer = window.setTimeout(() => {
				timer = null;
				refreshNow();
			}, REFRESH_DEBOUNCE_MS);
		};
		const onShown = () => {
			if (!missed || document.visibilityState !== "visible") return;
			missed = false;
			refreshNow();
		};
		window.addEventListener("kite:messages-changed", onMessagesChanged);
		document.addEventListener("visibilitychange", onShown);
		window.addEventListener("focus", onShown);
		return () => {
			if (timer) window.clearTimeout(timer);
			window.removeEventListener("kite:messages-changed", onMessagesChanged);
			document.removeEventListener("visibilitychange", onShown);
			window.removeEventListener("focus", onShown);
		};
	}, [enabled, messageId]);

	// An answer about to be asked again is held back, so a j pressed meanwhile waits for the corrected one.
	return stale ? null : (current?.response ?? null);
}
