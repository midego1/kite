"use client";

import { useViewHref } from "@/components/mail-search/use-view-href";
import { useOpenMessageHref } from "@/components/messages/client-message-open";
import { isTypingInInput } from "@/components/shortcuts/use-hotkeys";

/**
 * What Escape does in the glass reader: close the open message and return to its list. A field being typed in keeps
 * the key. Undefined where there is nothing to bind: outside a folder layout, or in the classic reader.
 */
export function useReaderClose(listHref: string | null): (() => void) | undefined {
	const openHref = useOpenMessageHref();
	const viewHref = useViewHref();
	if (!listHref) return undefined;
	return () => {
		if (!isTypingInInput(document.activeElement)) openHref(viewHref(listHref));
	};
}
