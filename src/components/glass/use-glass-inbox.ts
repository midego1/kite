"use client";

import { useSyncExternalStore } from "react";

function useRootAttribute(attribute: "data-design" | "data-inbox"): boolean {
	return useSyncExternalStore(
		attribute === "data-design" ? subscribeDesign : subscribeInbox,
		() => document.documentElement.hasAttribute(attribute),
		() => false,
	);
}

function subscribeTo(attribute: string) {
	return (onChange: () => void) => {
		const observer = new MutationObserver(onChange);
		observer.observe(document.documentElement, { attributes: true, attributeFilter: [attribute] });
		return () => observer.disconnect();
	};
}

const subscribeDesign = subscribeTo("data-design");
const subscribeInbox = subscribeTo("data-inbox");

/**
 * Whether the page on screen is drawn in the glass design, as `data-design` on <html> says (`inbox-design-utils.ts`
 * sets it before paint and on every navigation): for the shell and the controls every signed-in page shares.
 */
export function useGlass(): boolean {
	return useRootAttribute("data-design");
}

/** Whether that page is also a mail view (`data-inbox`): for the redrawn list and reader and what belongs to them. */
export function useGlassInbox(): boolean {
	return useRootAttribute("data-inbox");
}
