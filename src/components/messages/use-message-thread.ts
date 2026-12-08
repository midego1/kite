import { useEffect, useState } from "react";
import { authFetch, getClientSessionKey } from "@/lib/auth/client";
import { getCachedConversation, rememberConversation } from "@/lib/messages/detail-cache";
import { useKeyChanged } from "@/hooks/use-synced-state";
import type { ThreadMessage } from "@/hooks/types";
import type { UseMessageThreadResult } from "./conversation-thread-types";
import { fetchReaderThread } from "./reader-thread";
import type { ReaderThreadResponse } from "./reader-thread-types";
import { conversationOf } from "./reader-thread-utils";

/**
 * Loads every message in the conversation of `messageId`; refetches when mail changes. The first load is the
 * reader's own request for the message (shared, not repeated), so the conversation never waits for the message.
 * A message opened before starts from the conversation it had then, so its header and the messages around it do not
 * arrive after it.
 */
export function useMessageThread(messageId: string): UseMessageThreadResult {
	const [messages, setMessages] = useState<ThreadMessage[]>(() => getCachedConversation(messageId) ?? []);
	const [loading, setLoading] = useState(false);
	if (useKeyChanged(messageId)) setMessages(getCachedConversation(messageId) ?? []);

	useEffect(() => {
		let cancelled = false;
		let refreshTimer: number | null = null;
		async function load(first: boolean) {
			setLoading(true);
			const sessionKey = getClientSessionKey();
			try {
				const { ok, data } = first
					? await fetchReaderThread(messageId)
					: await authFetch(`/api/messages/${messageId}/thread`).then(async (response) => ({
							ok: response.ok,
							data: (await response.json()) as ReaderThreadResponse,
						}));
				const conversation = ok ? conversationOf(data) : [];
				if (ok) rememberConversation(messageId, conversation, sessionKey);
				if (!cancelled) setMessages(conversation);
			} catch {
				if (!cancelled) setMessages([]);
			} finally {
				if (!cancelled) setLoading(false);
			}
		}
		void load(true);
		function scheduleLoad() {
			if (document.visibilityState !== "visible") return;
			if (refreshTimer) window.clearTimeout(refreshTimer);
			refreshTimer = window.setTimeout(() => {
				refreshTimer = null;
				void load(false);
			}, 150);
		}
		window.addEventListener("kite:messages-changed", scheduleLoad);
		return () => {
			cancelled = true;
			window.removeEventListener("kite:messages-changed", scheduleLoad);
			if (refreshTimer) window.clearTimeout(refreshTimer);
		};
	}, [messageId]);

	return { messages, loading };
}
