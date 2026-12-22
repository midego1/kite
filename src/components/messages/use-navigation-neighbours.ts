"use client";

import { useEffect, useEffectEvent, useState } from "react";
import { AUTH_SESSION_CHANGED_EVENT, authFetch, getClientSessionKey } from "@/lib/auth/client";
import type { MessageNavigationResponse } from "@/app/api/messages/navigation/types";
import type { NavigationAnswer, NavigationNeighboursInput } from "./use-navigation-neighbours-types";
import { navigationRequestPath, takeOpenedUnreadMessage, warmedAnswerHolds } from "./message-detail-navigation-utils";

/** Changes come in bursts (a move, then its counts); the neighbours are asked again once they settle. */
const REFRESH_DEBOUNCE_MS = 300;

/** How long an answer asked ahead waits for the reader that steps to its message. */
const WARM_FOR_MS = 10_000;
const warmed = new Map<string, { at: number; path: string; request: Promise<MessageNavigationResponse> }>();
/** Shared only within the session that asked: an account switch never reuses another's answer. */
const warmKey = (path: string) => `${getClientSessionKey()}:${path}`;

function load(path: string): Promise<MessageNavigationResponse> {
	return authFetch(path).then((response) => {
		if (!response.ok) throw new Error("Unable to load message navigation");
		return response.json() as Promise<MessageNavigationResponse>;
	});
}

/**
 * Asks ahead for the neighbours of a message next to the open one (`steppedRequestPath`), so a j or k pressed right
 * after arriving there does not wait for the server first. The reader that steps there takes the request over once.
 */
export function warmNavigationNeighbours(path: string): void {
	const now = Date.now();
	for (const [key, entry] of warmed) if (now - entry.at >= WARM_FOR_MS) warmed.delete(key);
	const key = warmKey(path);
	if (warmed.has(key)) return;
	const request = load(path);
	// A failed request is asked again by the reader itself.
	request.catch(() => {
		if (warmed.get(key)?.request === request) warmed.delete(key);
	});
	warmed.set(key, { at: now, path, request });
}

function takeWarmed(path: string): Promise<MessageNavigationResponse> | null {
	const key = warmKey(path);
	const entry = warmed.get(key);
	warmed.delete(key);
	return entry && Date.now() - entry.at < WARM_FOR_MS ? entry.request : null;
}

// A change to the mail may move the order, so answers asked ahead are dropped, except when it only read messages
// the answer already counted as unread.
if (typeof window !== "undefined") {
	window.addEventListener("kite:messages-changed", (event) => {
		const readIds = (event as CustomEvent<{ readIds?: string[] } | null>).detail?.readIds;
		for (const [key, entry] of warmed) if (!warmedAnswerHolds(entry.path, readIds)) warmed.delete(key);
	});
	// An account change forgets them all.
	window.addEventListener(AUTH_SESSION_CHANGED_EVENT, () => warmed.clear());
}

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
}: NavigationNeighboursInput): NavigationAnswer | null {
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
		void (takeWarmed(path) ?? load(path))
			.then((response) => {
				if (cancelled || getClientSessionKey() !== sessionKey) return;
				setAnswer({ path, base, messageId, sentUnread: openUnread, response });
			})
			.catch(() => {
				if (!cancelled) setAnswer({ path, base, messageId, sentUnread: openUnread, response: null });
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
	return stale ? null : current;
}
