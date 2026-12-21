import { useEffect, useRef } from "react";
import { needsScrollReset, type SeenScroll } from "./message-content-scroll-utils";

/**
 * The reader's scroll pane starts each message at its top. Writing `scrollTop` makes the browser lay the new
 * message out at once, so it is written only when the pane is known to be scrolled: its position is kept from its
 * own scroll events (read while the layout is clean), and a pane that is new, or was never scrolled, is at the top.
 */
export function useMessageContentScroll(messageId: string) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const seen = useRef<SeenScroll<HTMLDivElement>>({ element: null, top: 0 });

	useEffect(() => {
		const element = scrollRef.current;
		if (element && needsScrollReset(seen.current, element)) element.scrollTop = 0;
		seen.current = { element, top: 0 };
	}, [messageId]);

	function handleScroll() {
		const element = scrollRef.current;
		seen.current = { element, top: element?.scrollTop ?? 0 };
	}

	return { scrollRef, handleScroll };
}
