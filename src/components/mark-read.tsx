"use client";

import { useEffect } from "react";
import { authFetch } from "@/lib/auth/client";
import { markMessagesReadInCaches } from "@/hooks/utils";

export function MarkAsRead({ messageId }: { messageId: string }) {
	useEffect(() => {
		authFetch(`/api/messages/${messageId}/read`, { method: "POST" })
			.then((response) => {
				if (!response.ok) return;
				markMessagesReadInCaches([messageId], true);
				// Says which message was read, so what already counts it (the reader's Newer and Older) need not ask again.
				window.dispatchEvent(new CustomEvent("kite:messages-changed", { detail: { readIds: [messageId] } }));
			})
			.catch(() => {
				// silently fail
			});
	}, [messageId]);

	return null;
}
