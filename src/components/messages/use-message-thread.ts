import { useEffect, useState } from "react";
import { getClientSessionKey } from "@/lib/auth/client";
import { getCachedConversation, rememberConversation } from "@/lib/messages/detail-cache";
import { useKeyChanged } from "@/hooks/use-synced-state";
import type { ThreadMessage } from "@/hooks/types";
import type { UseMessageThreadResult } from "./conversation-thread-types";
import { replaceInPlace } from "./reader-place";
import { fetchReaderThread, keptReaderThread, refetchConversation } from "./reader-thread";
import { conversationOf } from "./reader-thread-utils";

/**
 * Loads every message in the conversation of `messageId`; refetches when mail changes. The first load is the
 * reader's own request for the message (shared, not repeated), so the conversation never waits for the message.
 * A message opened before starts from the conversation it had then, so its header and the messages around it do not
 * arrive after it, and one kept in this browser (the local copy) starts from there; the server's answer replaces both.
 */
export function useMessageThread(messageId: string): UseMessageThreadResult {
	const [messages, setMessages] = useState<ThreadMessage[]>(() => getCachedConversation(messageId) ?? []);
	const [loading, setLoading] = useState(false);
	if (useKeyChanged(messageId)) setMessages(getCachedConversation(messageId) ?? []);

	useEffect(() => {
		let cancelled = false;
		let refreshTimer: number | null = null;
		let answered = false;
		let fromCopy = false;
		function show(conversation: ThreadMessage[]) {
			if (cancelled) return;
			if (fromCopy) replaceInPlace(messageId, () => setMessages(conversation));
			else setMessages(conversation);
			fromCopy = false;
		}
		async function load(first: boolean) {
			setLoading(true);
			const sessionKey = getClientSessionKey();
			try {
				const { ok, data } = await (first ? fetchReaderThread(messageId) : refetchConversation(messageId));
				const conversation = ok ? conversationOf(data) : [];
				if (ok) rememberConversation(messageId, conversation, sessionKey);
				// A failure leaves the kept conversation up; the reader itself goes when the message is gone.
				if (ok) answered = true;
				if (ok || !fromCopy) show(conversation);
			} catch {
				if (!fromCopy) show([]);
			} finally {
				if (!cancelled) setLoading(false);
			}
		}
		void load(true);
		if (!getCachedConversation(messageId))
			void keptReaderThread(messageId)?.then((kept) => {
				if (cancelled || answered || !kept) return;
				fromCopy = true;
				setMessages(conversationOf(kept));
			});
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
