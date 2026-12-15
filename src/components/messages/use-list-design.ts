"use client";

import clsx from "clsx";
import type { RefObject } from "react";
import { useGlassInbox } from "@/components/glass/use-glass-inbox";
import { useRovingRows } from "./use-roving-rows";

/** What the inbox design changes about a folder list's own element and the page around it. */
export function useListDesign(
	listRef: RefObject<HTMLElement | null>,
	{ loading, count, compact }: { loading: boolean; count: number; compact: boolean },
) {
	const glass = useGlassInbox();
	useRovingRows(listRef, glass);
	// A first page on its way draws placeholder rows; a list already on screen stays while it refreshes.
	const skeleton = glass && loading && count === 0;
	const classicRows = compact ? "flex flex-col gap-0.5 py-1.5" : "divide-y divide-neutral-100";
	return {
		glass,
		skeleton,
		pageClassName: glass ? "glass-list" : undefined,
		listProps: {
			"aria-busy": skeleton || undefined,
			// The skip link goes to the list itself in the glass design (`SkipToContent`).
			"data-glass-collection": glass ? "" : undefined,
			className: clsx("outline-none", glass ? "flex flex-col pb-2" : classicRows),
		},
	};
}
