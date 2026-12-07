"use client";

import { useSyncExternalStore } from "react";

function subscribe(onChange: () => void) {
	const observer = new MutationObserver(onChange);
	observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-inbox"] });
	return () => observer.disconnect();
}

/**
 * Whether the page on screen is a mail view in the glass design, as `data-inbox` on <html> says
 * (`inbox-design-utils.ts` sets it before paint and on every navigation).
 */
export function useGlassInbox(): boolean {
	return useSyncExternalStore(
		subscribe,
		() => document.documentElement.hasAttribute("data-inbox"),
		() => false,
	);
}
