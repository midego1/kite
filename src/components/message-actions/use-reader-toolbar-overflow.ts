"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { packToolbarActions, type OverflowItem } from "@/components/messages/bulk-toolbar-overflow-utils";
import {
	hasVisibleActions,
	initialVisibleActions,
	initialWordlessTools,
	rememberVisibleActions,
	rememberWordlessTools,
	sameActions,
	wordlessTools,
} from "./reader-toolbar-overflow-utils";

/** Marks the header's flexible spacer, whose width is the room the reader toolbar could still grow into. */
export const READER_TOOLBAR_SPACER_ATTR = "data-reader-toolbar-spacer";
/** On an action wrapper: measured, and moved into "More actions" when it does not fit. */
export const OVERFLOW_ID_ATTR = "data-overflow-id";
/** On a wrapper that must always show (More actions, Delete): its width is set aside before packing. */
export const OVERFLOW_FIXED_ATTR = "data-overflow-fixed";

/** On every named tool's wrapper, one that moves or one that stays. */
export const TOOL_ATTR = "data-tool";

/** How wide a glass tool is with its word, by that word: known once shown, and still when its icon stands alone. */
const wordedWidths = new Map<string, number>();

/** The glass row's tools at their width with the word; null without any, or while a word was never seen. */
function wordedTools(row: HTMLElement): OverflowItem[] | null {
	const tools: OverflowItem[] = [];
	for (const label of row.querySelectorAll<HTMLElement>(".glass-tool-label")) {
		const slot = label.closest<HTMLElement>(`[${TOOL_ATTR}]`);
		const word = label.textContent ?? "";
		if (!slot) continue;
		// One pixel wide is a word kept for assistive technology only.
		if (label.offsetWidth > 1) wordedWidths.set(word, slot.getBoundingClientRect().width);
		const width = wordedWidths.get(word);
		if (width === undefined) return null;
		tools.push({ id: slot.getAttribute(TOOL_ATTR)!, width });
	}
	return tools.length > 0 ? tools : null;
}

/**
 * The error text's width at its natural size, capped at its own max-width. Its current box is the wrong figure: when
 * the row is full the error is the one shrinkable child and absorbs the overflow, so measuring it squeezed would
 * reserve a sliver, leave every action inline and collapse the message to an ellipsis.
 */
function naturalLeadWidth(lead: HTMLElement) {
	const maxWidth = parseFloat(getComputedStyle(lead).maxWidth);
	return Number.isFinite(maxWidth) ? Math.min(lead.scrollWidth, maxWidth) : lead.scrollWidth;
}

/**
 * Which of `ids`, in priority order, the reader toolbar has room to show inline, measured against the header it
 * sits in rather than a breakpoint: a 360px phone and a window with a wide list beside the reader are both
 * "narrow" here when the row would not fit. The rest move into "More actions", so the row never wraps and never
 * pushes More or Delete out of the header.
 *
 * `rootRef` goes on the toolbar's flex row. Every action wrapper carries `data-overflow-id`, and what must stay
 * (More, Delete) `data-overflow-fixed`. An action that has overflowed stays rendered, `invisible absolute`, so its
 * natural width can still be measured; `invisible` also keeps it out of the tab order and the accessibility tree.
 * The room is the row's own width plus the header's spacer: the row grows by exactly what the spacer gives up,
 * so the figure does not depend on which actions are showing. On a phone the row fills the header itself and
 * there is no spacer. `measureKey` should change whenever an action's label (so its width) can change.
 *
 * The glass row's tools carry words, and those go first: `wordless` names the tools that show their icon alone, from
 * the end of the row, and only when icons do not fit either does an action move into the menu.
 *
 * Every opened message draws a new toolbar, and reading a width while it is drawn makes the browser lay the whole
 * new message out on the spot, and again once the rest has rendered. So a toolbar whose key was measured before
 * starts from what fitted then (almost always in the same room) and measures nothing while it is drawn: the resize
 * observer reports every element it starts to watch once, after the frame's layout, where reading costs nothing,
 * and corrects the rare answer that no longer holds. Only the first toolbar of a key is measured before its paint.
 */
export function useReaderToolbarOverflow(ids: string[], measureKey: string) {
	const rootRef = useRef<HTMLDivElement>(null);
	// Until the first measurement: what fitted last time, else every action.
	const [visibleIds, setVisibleIds] = useState<Set<string>>(() => initialVisibleActions(measureKey, ids));
	const [wordless, setWordless] = useState(() => initialWordlessTools(measureKey));

	useLayoutEffect(() => {
		const root = rootRef.current;
		if (!root) return;
		const spacer = root.parentElement?.querySelector<HTMLElement>(`:scope > [${READER_TOOLBAR_SPACER_ATTR}]`) ?? null;

		function recompute() {
			const row = root!;
			const gap = parseFloat(getComputedStyle(row).columnGap) || 0;
			const available = row.getBoundingClientRect().width + (spacer ? spacer.getBoundingClientRect().width : 0);
			const fixed = [...row.querySelectorAll<HTMLElement>(`[${OVERFLOW_FIXED_ATTR}]`)];
			const lead = row.querySelector<HTMLElement>("[data-overflow-lead]");
			const leadWidth = lead ? naturalLeadWidth(lead) + gap : 0;
			const more = row.querySelector<HTMLElement>("[data-reader-more]")?.getBoundingClientRect().width ?? 0;
			const worded = wordedTools(row);
			// The tools, More actions, and a gap between each two.
			const others = leadWidth + more + gap * (worded?.length ?? 0);
			const iconsAlone = worded ? wordlessTools(available, others, more, worded) : new Set<string>();
			const widthOf = (el: HTMLElement | null) => {
				const tool = el?.getAttribute(TOOL_ATTR) ?? "";
				if (iconsAlone.has(tool)) return more;
				return worded?.find((item) => item.id === tool)?.width ?? el?.getBoundingClientRect().width ?? 0;
			};
			// A gap sits between the last action and the first fixed item, and between the fixed items.
			const reserved = fixed.reduce((sum, el) => sum + widthOf(el) + gap, 0) + leadWidth;
			const items: OverflowItem[] = ids.map((id) => ({
				id,
				width: widthOf(row.querySelector<HTMLElement>(`[${OVERFLOW_ID_ATTR}="${id}"]`)),
			}));
			// An action too wide for what is left (Reply all, with its label) must not hide the icon-only ones after it.
			const next = packToolbarActions(worded ? available + 0.5 : available, reserved, gap, items, {
				skipOversized: true,
			});
			rememberVisibleActions(measureKey, next);
			rememberWordlessTools(measureKey, iconsAlone);
			return { next, iconsAlone };
		}
		const apply = ({ next, iconsAlone }: ReturnType<typeof recompute>) => {
			setVisibleIds((current) => (sameActions(current, next) ? current : next));
			setWordless((current) => (sameActions(current, iconsAlone) ? current : iconsAlone));
		};

		// Nothing remembered for this key: measured now, so the first toolbar never paints a row that does not fit.
		if (!hasVisibleActions(measureKey)) apply(recompute());
		const observer = new ResizeObserver(() => apply(recompute()));
		observer.observe(root);
		if (spacer) observer.observe(spacer);
		// A web font that finishes loading after mount changes every label's width without resizing anything. Fonts
		// already loaded change nothing, and asking then would only measure during the draw after all.
		let cancelled = false;
		if (document.fonts && document.fonts.status !== "loaded")
			void document.fonts.ready.then(() => {
				if (cancelled) return;
				// Words measured in the fallback font are measured again, each once it is shown.
				wordedWidths.clear();
				apply(recompute());
			});
		return () => {
			cancelled = true;
			observer.disconnect();
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps -- `measureKey` stands in for `ids` and every label.
	}, [measureKey]);

	return { rootRef, visibleIds, wordless };
}
