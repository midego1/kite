"use client";

import { useEffect, useState } from "react";
import { authFetch, getClientSessionKey } from "@/lib/auth/client";
import type { MessageNavigationPositionResponse } from "@/app/api/messages/navigation/types";
import type { PositionAnswer, ReaderPositionProps } from "./reader-position-types";

/**
 * How long a message has to stay open before its place is counted. A count that has been sent cannot be stopped on the
 * server, and the database answers one query at a time (Node runs it on the only thread), so a count for a message the
 * reader is only passing through would hold up the next one's own requests.
 */
const COUNT_AFTER_MS = 600;

/**
 * The open message's place in the reader's order. It is a request of its own, because the count reads the whole
 * folder: the counter is mounted once the message is on screen, and it asks only when the neighbours are known and the
 * message has then stayed open for `COUNT_AFTER_MS`, so stepping through mail sends none. A new neighbours answer (mail
 * arrived or moved) asks again, and the old number stays until the new one is in. The counter is mounted per message
 * and folder view, so an answer kept here is never another one's.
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
		const timer = window.setTimeout(() => {
			void authFetch(path, { signal: controller.signal })
				.then(async (response) => (response.ok ? ((await response.json()) as MessageNavigationPositionResponse) : null))
				.then(settle)
				.catch(() => settle(null));
		}, COUNT_AFTER_MS);
		return () => {
			window.clearTimeout(timer);
			controller.abort();
		};
	}, [path, neighbours]);

	return answer?.response ?? null;
}
