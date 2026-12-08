"use client";

import { useEffect, useState } from "react";
import { authFetch, getClientSessionKey } from "@/lib/auth/client";
import type { MessageNavigationPositionResponse } from "@/app/api/messages/navigation/types";
import type { PositionAnswer, ReaderPositionProps } from "./reader-position-types";

/**
 * The open message's place in the reader's order. It is a request of its own, because the count reads the whole
 * folder: it is made only once the message is on screen and its neighbours are known, so neither waits for it. A new
 * neighbours answer (mail arrived or moved) asks again, and the old number stays until the new one is in. The counter
 * is mounted per message and folder view, so an answer kept here is never another one's.
 */
export function useNavigationPosition({
	path,
	neighbours,
}: ReaderPositionProps): MessageNavigationPositionResponse | null {
	const [answer, setAnswer] = useState<PositionAnswer | null>(null);

	useEffect(() => {
		if (!path) return;
		const controller = new AbortController();
		const sessionKey = getClientSessionKey();
		const settle = (response: MessageNavigationPositionResponse | null) => {
			if (controller.signal.aborted || getClientSessionKey() !== sessionKey) return;
			setAnswer({ response });
		};
		void authFetch(path, { signal: controller.signal })
			.then(async (response) => (response.ok ? ((await response.json()) as MessageNavigationPositionResponse) : null))
			.then(settle)
			.catch(() => settle(null));
		return () => controller.abort();
	}, [path, neighbours]);

	return answer?.response ?? null;
}
