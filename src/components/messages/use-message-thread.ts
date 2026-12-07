import { useEffect, useState } from "react";
import { authFetch } from "@/lib/auth/client";
import { useKeyChanged } from "@/hooks/use-synced-state";
import type { ThreadMessage } from "@/hooks/types";
import type { UseMessageThreadResult } from "./conversation-thread-types";
import { fetchReaderThread } from "./reader-thread";
import type { ReaderThreadResponse } from "./reader-thread-types";
import { conversationOf } from "./reader-thread-utils";

/**
 * Loads every message in the conversation of `messageId`; refetches when mail changes. The first load is the
 * reader's own request for the message (shared, not repeated), so the conversation never waits for the message.
 */
export function useMessageThread(messageId: string): UseMessageThreadResult {
	const [messages, setMessages] = useState<ThreadMessage[]>([]);
	const [loading, setLoading] = useState(false);
	if (useKeyChanged(messageId)) setMessages([]);

	useEffect(() => {
		let cancelled = false;
		let refreshTimer: number | null = null;
		async function load(first: boolean) {
			setLoading(true);
			try {
				const { ok, data } = first
					? await fetchReaderThread(messageId)
					: await authFetch(`/api/messages/${messageId}/thread`).then(async (response) => ({
							ok: response.ok,
							data: (await response.json()) as ReaderThreadResponse,
						}));
				if (!cancelled) setMessages(ok ? conversationOf(data) : []);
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
