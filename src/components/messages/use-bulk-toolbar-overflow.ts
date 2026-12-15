"use client";

import { useLayoutEffect, useRef, useState } from "react";
import {
	COMPACT_TOOLBAR_GAP_PX,
	packToolbarActions,
	TOOLBAR_GAP_PX,
	type OverflowItem,
} from "./bulk-toolbar-overflow-utils";

/** The id under which the measurement clone holds an action's icon-only form. */
export const COMPACT_PREFIX = "compact:";

/**
 * The head's width as if it were not shrunk: the head may truncate its "N selected" text at the narrowest widths,
 * but how many actions fit must be judged against the full text (capped at the head's own max-width), or a
 * shrunken head would make room for actions that then push the count out again. The compact row shows the number
 * alone (`numberOnly`).
 */
function naturalHeadWidth(head: HTMLElement | null, numberOnly: boolean) {
	if (!head) return 0;
	const label = head.firstElementChild as HTMLElement | null;
	if (!label) return head.getBoundingClientRect().width;
	const margin = parseFloat(getComputedStyle(label).marginInlineEnd) || 0;
	const maxWidth = parseFloat(getComputedStyle(head).maxWidth);
	// The label's parts (the number and the words around it) shrink on their own; each part's scrollWidth is its
	// untruncated width, whereas the label's own scrollWidth would only report the shrunken boxes.
	const parts = Array.from(label.children) as HTMLElement[];
	const counted = numberOnly ? parts.filter((part) => part.hasAttribute("data-selected-count-number")) : parts;
	const natural =
		(counted.length > 0 ? counted.reduce((sum, part) => sum + part.scrollWidth, 0) : label.scrollWidth) + margin;
	return Number.isFinite(maxWidth) ? Math.min(natural, maxWidth) : natural;
}

/**
 * Which of `ids`, in priority order, the bulk toolbar has room to show inline, measured against the list
 * header's own current width rather than a fixed breakpoint: a 360px split-pane list and a 700px window are
 * both "narrow" here if the fully labelled row would not fit, and a wide one is not, whatever the browser
 * window around it measures. Where the labelled buttons do not all fit, the row turns `compact` (icons alone
 * under the same names, closer together, beside the number alone) and only what still does not fit moves into
 * "More actions", instead of being clipped by the panel's own `overflow-hidden`.
 *
 * Three refs wire this up: `containerRef` on the real, visible row (observed for its width); `headRef` on the
 * selected count at its start, read directly, live; and `measureRef` on a hidden, full-width clone of every
 * action in `ids`, labelled and compact, plus a `"__more__"` stand-in (`data-overflow-id` on each), used only to
 * read natural, unclipped widths that never depend on which ones end up visible. The stand-in's width counts
 * twice: for More actions and for Clear selection at the end, which is the same icon button.
 * `measureKey` should change whenever an action's label text (so its width) can change — the selected count,
 * read/unread wording, the folder's action set — since the ids alone do not capture that.
 */
export function useBulkToolbarOverflow(ids: string[], measureKey: string) {
	const containerRef = useRef<HTMLDivElement>(null);
	const headRef = useRef<HTMLDivElement>(null);
	const measureRef = useRef<HTMLDivElement>(null);
	// Optimistic until the first measurement (a layout effect, so it resolves before paint): everything fits
	// rather than everything overflowing, since most toolbars most of the time do have the room.
	const [visibleIds, setVisibleIds] = useState<Set<string>>(() => new Set(ids));
	const [compact, setCompact] = useState(false);

	useLayoutEffect(() => {
		const container = containerRef.current;
		const measure = measureRef.current;
		if (!container || !measure) return;

		function recompute() {
			const availableWidth = container!.clientWidth;
			const widthOf = (id: string) =>
				measure!.querySelector<HTMLElement>(`[data-overflow-id="${id}"]`)?.getBoundingClientRect().width ?? 0;
			const pack = (prefix: string, gap: number) => {
				const iconWidth = widthOf(`${prefix}__more__`);
				// More actions and Clear selection are always there. The extra gaps allow for the row's collapsing
				// spacer, which is not measured: better to show one action fewer at the exact boundary than to clip one.
				const reservedWidth = naturalHeadWidth(headRef.current, prefix !== "") + 2 * iconWidth + gap * 4;
				const items: OverflowItem[] = ids.map((id) => ({ id, width: widthOf(`${prefix}${id}`) }));
				return packToolbarActions(availableWidth, reservedWidth, gap, items);
			};
			const labelled = pack("", TOOLBAR_GAP_PX);
			const iconsOnly = labelled.size < ids.length;
			setCompact(iconsOnly);
			setVisibleIds(iconsOnly ? pack(COMPACT_PREFIX, COMPACT_TOOLBAR_GAP_PX) : labelled);
		}

		recompute();
		const observer = new ResizeObserver(recompute);
		observer.observe(container);
		// A web font that finishes loading after mount changes every label's width without resizing anything.
		let cancelled = false;
		void document.fonts?.ready.then(() => {
			if (!cancelled) recompute();
		});
		return () => {
			cancelled = true;
			observer.disconnect();
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps -- `measureKey` stands in for `ids` and every label.
	}, [measureKey]);

	return { containerRef, headRef, measureRef, visibleIds, compact };
}
