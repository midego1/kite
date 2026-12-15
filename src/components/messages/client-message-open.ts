"use client";

import { createContext, useCallback, useContext } from "react";
import { useRouter } from "next/navigation";
import { drawnByListLayout, openedMessageId } from "./client-message-open-utils";
import { warmReaderThread } from "./reader-thread";

/** The list a `MessageSplitLayout` draws, and the messages under it, from the address alone. */
export const ListLayoutContext = createContext<string | null>(null);

/**
 * Goes to a message or back to its list. Inside the folder layout that draws it, that is only a new address
 * (`history.pushState`, which the router follows): no server round trip, and Back and Forward still work. The
 * message's request starts here, before the reader renders. Anywhere else it is an ordinary navigation.
 */
export function useOpenMessageHref(): (href: string, options?: { replace?: boolean }) => void {
	const router = useRouter();
	const listHref = useContext(ListLayoutContext);
	return useCallback(
		(href: string, options: { replace?: boolean } = {}) => {
			if (listHref !== null && drawnByListLayout(href, listHref)) {
				const messageId = openedMessageId(href, listHref);
				// Not for the message already open: no reader would take the request over.
				if (messageId && window.location.pathname !== href.split(/[?#]/, 1)[0]) warmReaderThread(messageId);
				if (options.replace) window.history.replaceState(null, "", href);
				else window.history.pushState(null, "", href);
				return;
			}
			if (options.replace) router.replace(href);
			else router.push(href);
		},
		[listHref, router],
	);
}
