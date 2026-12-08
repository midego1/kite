"use client";

import type { MouseEvent } from "react";
import { useT } from "@/lib/i18n/use-t";

export const MAIN_CONTENT_ID = "main-content";

/**
 * Goes to the mail collection on screen instead of the page's start, past its header: the glass list marks itself with
 * `data-glass-collection`. Elsewhere, and while that list is out of sight, the link goes to the main content.
 */
function skipToCollection(event: MouseEvent<HTMLAnchorElement>) {
	const collection = document.querySelector<HTMLElement>("[data-glass-collection]");
	if (!collection || collection.getClientRects().length === 0 || collection.closest("[inert]")) return;
	event.preventDefault();
	collection.focus();
}

/** The first tab stop of every signed-in layout; hidden until it takes focus. */
export function SkipToContent() {
	const t = useT();
	return (
		<a
			href={`#${MAIN_CONTENT_ID}`}
			onClick={skipToCollection}
			className="sr-only focus:not-sr-only focus:fixed focus:start-3 focus:top-3 focus:z-[130] focus:rounded-full focus:bg-white focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-blue-700 focus:shadow-lg focus:ring-2 focus:ring-blue-600"
		>
			{t("Skip to main content")}
		</a>
	);
}
