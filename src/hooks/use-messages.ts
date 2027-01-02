import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MAILBOXES_CHANGED_EVENT } from "@/components/mailbox-provider-utils";
import { loadWithRetries } from "./retry-utils";
import type { Message, MessageFilterOptions, MessageFolder, MessageListResponse } from "./types";
import {
	clearMessageCountsCache,
	clearMessageListCache,
	fetchMessageList,
	getCachedMessageList,
	getMessageListFetchedAt,
	getMessageQueryParams,
	isLocalAnswer,
	isRefusedList,
} from "./utils";

const REFRESH_DEBOUNCE_MS = 150;
const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

export function useMessages(
	folder: MessageFolder,
	mailboxId?: string | null,
	filters?: MessageFilterOptions,
	enabled = true,
	folderId?: string | null,
) {
	const [messages, setMessages] = useState<Message[]>([]);
	const [isLoading, setIsLoading] = useState(true);
	const [total, setTotal] = useState(0);
	const [limit, setLimit] = useState(filters?.limit ?? 25);
	const [offset, setOffset] = useState(filters?.offset ?? 0);
	const [nextCursor, setNextCursor] = useState<string | null>(null);
	const [checkedAt, setCheckedAt] = useState<number | null>(null);
	const [unavailable, setUnavailable] = useState(false);
	const [semantic, setSemantic] = useState<MessageListResponse["semantic"]>(undefined);
	const [semanticReason, setSemanticReason] = useState<string | undefined>(undefined);
	const [keywordTotal, setKeywordTotal] = useState<number | undefined>(undefined);
	// Rows of another mailbox scope (switching to or from All mailboxes) are dropped, not shown while loading.
	const loadedScope = useRef(mailboxId);

	const unreadCount = messages.filter((m) => m.direction === "inbound" && !m.read).length;

	// A layout effect so a list already in the cache is painted on the first frame
	// instead of flashing an empty "0 of 0" list until the async fetch resolves.
	useIsomorphicLayoutEffect(() => {
		if (!enabled) return;
		let cancelled = false;
		let refreshTimer: number | null = null;
		let requestNumber = 0;
		let showsLocalCopy = false;

		function apply(data: MessageListResponse) {
			setMessages(data.messages ?? []);
			setTotal(data.total ?? 0);
			setLimit(data.limit ?? filters?.limit ?? 25);
			setOffset(data.offset ?? filters?.offset ?? 0);
			setNextCursor(data.nextCursor ?? null);
			setCheckedAt(getMessageListFetchedAt(data));
			setUnavailable(isRefusedList(data));
			setSemantic(data.semantic);
			setSemanticReason(data.semanticReason);
			setKeywordTotal(data.keywordTotal);
		}

		async function loadMessages(force = false, showLoading = false) {
			const currentRequest = ++requestNumber;
			if (showLoading) setIsLoading(true);
			try {
				const params = getMessageQueryParams(folder, mailboxId, filters, folderId);
				const isWanted = () => !cancelled && currentRequest === requestNumber;
				const data = await loadWithRetries(() => fetchMessageList(params, force), isWanted);
				if (!cancelled && currentRequest === requestNumber) {
					// A refresh that failed (no list in the answer) leaves the local copy's rows on screen.
					if (showsLocalCopy && !Array.isArray(data.messages)) return;
					apply(data);
					// The mailbox list this page has still offers a mailbox that is gone: a fresh one leaves it out.
					if (isRefusedList(data)) window.dispatchEvent(new Event(MAILBOXES_CHANGED_EVENT));
					showsLocalCopy = isLocalAnswer(data);
					// Rows from the local copy are on screen: the server is asked at once and its answer replaces them.
					if (showsLocalCopy) {
						setIsLoading(false);
						void loadMessages();
					}
				}
			} finally {
				if (!cancelled && currentRequest === requestNumber) setIsLoading(false);
			}
		}

		const cached = getCachedMessageList(getMessageQueryParams(folder, mailboxId, filters, folderId));
		if (cached) {
			apply(cached);
			setIsLoading(false);
		} else {
			if (loadedScope.current !== mailboxId) setMessages([]);
			void loadMessages(false, true);
		}
		loadedScope.current = mailboxId;
		// A change while the tab is hidden is not refetched then, and suggestion changes do not move the
		// mail revision the polling hook checks on return, so the list catches up when the tab is shown.
		let staleWhileHidden = false;
		function onMessagesChanged() {
			clearMessageListCache();
			clearMessageCountsCache();
			if (document.visibilityState !== "visible") {
				staleWhileHidden = true;
				return;
			}
			if (refreshTimer) window.clearTimeout(refreshTimer);
			refreshTimer = window.setTimeout(() => {
				refreshTimer = null;
				void loadMessages(true);
			}, REFRESH_DEBOUNCE_MS);
		}
		function onVisibilityChange() {
			if (!staleWhileHidden || document.visibilityState !== "visible") return;
			staleWhileHidden = false;
			onMessagesChanged();
		}
		window.addEventListener("kite:messages-changed", onMessagesChanged);
		document.addEventListener("visibilitychange", onVisibilityChange);

		return () => {
			cancelled = true;
			window.removeEventListener("kite:messages-changed", onMessagesChanged);
			document.removeEventListener("visibilitychange", onVisibilityChange);
			if (refreshTimer) window.clearTimeout(refreshTimer);
		};
	}, [
		enabled,
		filters?.cursor,
		filters?.group,
		filters?.limit,
		filters?.offset,
		filters?.query,
		filters?.read,
		filters?.semantic,
		filters?.title,
		folder,
		folderId,
		mailboxId,
	]);

	return {
		messages,
		unreadCount,
		isLoading,
		total,
		limit,
		offset,
		nextCursor,
		semantic,
		semanticReason,
		keywordTotal,
		checkedAt,
		unavailable,
		updateMessages: setMessages,
	};
}
