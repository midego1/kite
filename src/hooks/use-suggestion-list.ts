import { useCallback, useEffect, useRef, useState } from "react";
import { AUTH_SESSION_CHANGED_EVENT, authFetch } from "@/lib/auth/client";
import type { AuthSessionChangedDetail } from "@/lib/auth/client-types";
import { AGENT_SUGGESTION_EVENT } from "./message-realtime-utils";
import { createSuggestionListStore } from "./suggestion-list-store";

const store = createSuggestionListStore((url) => authFetch(url), {
	setTimeout: (callback, ms) => window.setTimeout(callback, ms),
	clearTimeout: (handle) => window.clearTimeout(handle as number),
});
if (typeof window !== "undefined") {
	// Signed in to another account: the readers on screen load its suggestions. Signed out: they only empty, since
	// a request now would be refused and send the page to the sign-in screen. Starting over: the readers mount again
	// and ask by themselves, while those still on screen would ask for the other account's mailbox.
	window.addEventListener(AUTH_SESSION_CHANGED_EVENT, (event) => {
		const detail = (event as CustomEvent<AuthSessionChangedDetail>).detail;
		store.reset({ reload: detail?.authenticated === true && !detail.startOver });
	});
	window.addEventListener(AGENT_SUGGESTION_EVENT, store.scheduleRefresh);
	window.addEventListener("kite:messages-changed", store.scheduleRefresh);
}

/**
 * A suggestions API response, refetched whenever a suggestion or the mail changes. `data` is null until
 * the first response for the current URL arrives, so a list for a previous URL never shows. A failed
 * refresh keeps the last response. Readers of the same URL (the For you sidebar item, the For you page and the
 * empty reading pane, for instance) share one response, one request and one refresh timer
 * (`suggestion-list-store.ts`): a reader that mounts shows the last response at once and refreshes it in the
 * background, joining a request already in flight, and an event or a `reload()` refreshes it once for all of them
 * (once more after a request that was already running). A sign-out or account switch clears everything. A reader with `enabled` false holds no data and asks for nothing.
 */
export function useSuggestionList<T>(url: string, enabled = true): { data: T | null; reload: () => void } {
	const [state, setState] = useState<{ url: string; data: T } | null>(null);
	const reloadRef = useRef<() => void>(() => undefined);

	useEffect(() => {
		// Off while the reader cannot tell yet which list it wants (no mailbox, as when signed out): no request.
		if (!enabled) return;
		const sync = () => {
			const data = store.read(url);
			setState(data === undefined ? null : { url, data: data as T });
		};
		const unsubscribe = store.subscribe(url, sync);
		reloadRef.current = () => void store.load(url, true);
		sync();
		void store.load(url);
		return unsubscribe;
	}, [url, enabled]);

	const reload = useCallback(() => reloadRef.current(), []);
	return { data: enabled && state?.url === url ? state.data : null, reload };
}
