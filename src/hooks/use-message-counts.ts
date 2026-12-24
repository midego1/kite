import { useEffect, useLayoutEffect, useState } from "react";
import { loadWithRetries } from "./retry-utils";
import type { MessageCounts, MessageCountsDelta, MessageFolder } from "./types";
import { clearMessageCountsCache, fetchMessageCounts, isLocalAnswer, wantCountsBreakdown } from "./utils";
import { createEmptyFolderCounts } from "@/app/api/messages/counts/utils";
import { publishStartupStats } from "@/components/startup-stats";
import { applyMessageCountsDelta, countsDeltaInScope } from "@/lib/mailboxes/mailbox-counts-utils";

const REFRESH_DEBOUNCE_MS = 150;

const emptyCounts: MessageCounts = {
	folders: createEmptyFolderCounts(),
	customFolders: {},
	mailboxes: [],
};

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/**
 * The counts of a mailbox scope. `breakdown` asks for that folder's numbers per mailbox as well (`mailboxes[].folders`,
 * read with `mailboxFolderCount`); every hook on the same scope shares one request, which carries what they all want.
 * `answered` says the counts are of this scope and breakdown: after a change of scope the previous answer stays on
 * screen until the next lands, and a refresh of the same scope keeps it true. `ownCounts` is empty until then, for a
 * place that would show the previous mailbox's numbers as this one's.
 */
export function useMessageCounts(mailboxId?: string | null, enabled = true, breakdown?: MessageFolder) {
	const [counts, setCounts] = useState<MessageCounts>(emptyCounts);
	const [isLoading, setIsLoading] = useState(enabled);
	const key = `${mailboxId ?? ""}\u0000${breakdown ?? ""}`;
	const [answeredKey, setAnsweredKey] = useState<string | null>(null);

	// A layout effect: every hook of a render has said what it wants before the first of them fetches.
	useIsomorphicLayoutEffect(() => {
		if (!breakdown) return;
		return wantCountsBreakdown(mailboxId, breakdown);
	}, [breakdown, mailboxId]);

	useEffect(() => {
		if (!enabled) return;

		let cancelled = false;
		let refreshTimer: number | null = null;
		let requestNumber = 0;
		let staleWhileHidden = false;

		async function loadCounts(force = false) {
			const currentRequest = ++requestNumber;
			setIsLoading(true);
			try {
				const isWanted = () => !cancelled && currentRequest === requestNumber;
				const nextCounts = await loadWithRetries(() => fetchMessageCounts(mailboxId, force), isWanted);
				if (!cancelled && currentRequest === requestNumber) {
					setCounts(nextCounts ?? emptyCounts);
					setAnsweredKey(key);
					// The startup screen's mail line reads the Inbox unread count of the first answer.
					if (nextCounts) publishStartupStats({ unread: nextCounts.folders.inbox.unread });
					// Counts from the local copy are on screen: the server is asked at once and its answer replaces them.
					if (isLocalAnswer(nextCounts)) void loadCounts();
				}
			} catch {
				// Every attempt failed: the counts there were stay, and `answered` keeps saying whose they are.
			} finally {
				if (!cancelled && currentRequest === requestNumber) setIsLoading(false);
			}
		}

		void loadCounts();
		function onMessagesChanged() {
			clearMessageCountsCache();
			requestNumber += 1;
			if (document.visibilityState !== "visible") {
				if (refreshTimer) window.clearTimeout(refreshTimer);
				refreshTimer = null;
				staleWhileHidden = true;
				setIsLoading(true);
				return;
			}
			staleWhileHidden = false;
			if (refreshTimer) window.clearTimeout(refreshTimer);
			refreshTimer = window.setTimeout(() => {
				refreshTimer = null;
				if (document.visibilityState !== "visible") {
					staleWhileHidden = true;
					setIsLoading(true);
					return;
				}
				void loadCounts(true);
			}, REFRESH_DEBOUNCE_MS);
		}
		function onVisibilityChange() {
			if (staleWhileHidden && document.visibilityState === "visible") onMessagesChanged();
		}
		function onMessageCountsDelta(event: Event) {
			const detail = (event as CustomEvent<MessageCountsDelta>).detail;
			if (!detail) return;
			setCounts((current) => applyMessageCountsDelta(current, countsDeltaInScope(detail, mailboxId)));
		}
		window.addEventListener("kite:messages-changed", onMessagesChanged);
		window.addEventListener("kite:message-counts-changed", onMessagesChanged);
		window.addEventListener("kite:message-counts-delta", onMessageCountsDelta);
		document.addEventListener("visibilitychange", onVisibilityChange);

		return () => {
			cancelled = true;
			window.removeEventListener("kite:messages-changed", onMessagesChanged);
			window.removeEventListener("kite:message-counts-changed", onMessagesChanged);
			window.removeEventListener("kite:message-counts-delta", onMessageCountsDelta);
			document.removeEventListener("visibilitychange", onVisibilityChange);
			if (refreshTimer) window.clearTimeout(refreshTimer);
		};
	}, [breakdown, enabled, key, mailboxId]);

	const answered = answeredKey === key;
	return { counts, ownCounts: answered ? counts : emptyCounts, isLoading: enabled && isLoading, answered };
}
