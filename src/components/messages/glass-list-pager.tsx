"use client";

import { useLayoutEffect, useRef, type RefObject } from "react";
import { GlassIconButton } from "@/components/glass/kit/glass-button";
import { GlassIcon } from "@/components/glass/kit/glass-icon";
import type { GlassIconName } from "@/components/glass/kit/glass-icon-types";
import { Tooltip } from "@/components/ui/tooltip";
import { useT } from "@/lib/i18n/use-t";
import type { MessageListPagerState } from "./message-list-pager-types";

/** An arrow that leads nowhere right now keeps the focus: a page on its way must not take it from who pressed it. */
function PagerArrow({ icon, label, go }: { icon: GlassIconName; label: string; go: (() => void) | null }) {
	return (
		<Tooltip label={label}>
			<GlassIconButton label={label} aria-disabled={go === null || undefined} onClick={go ?? undefined}>
				<GlassIcon name={icon} size={1} />
			</GlassIconButton>
		</Tooltip>
	);
}

/**
 * "1 - 25 of 308" and the arrows of a glass list with more than one page, on a line of their own under the rows: always
 * on screen, over no row, and taking no room from the first email. `locked` while rows are selected, since a page
 * change drops the selection; the line stays, so the rows do not move under the pointer.
 */
export function GlassListPager({ pager, locked }: { pager: MessageListPagerState; locked: boolean }) {
	const t = useT();
	return (
		<div className="glass-pager">
			<span>{t("{start} - {end} of {total}", pager.range)}</span>
			<PagerArrow icon="back" label={t("Previous page")} go={pager.canPrevious && !locked ? pager.previous : null} />
			<PagerArrow icon="next" label={t("Next page")} go={pager.canNext && !locked ? pager.next : null} />
		</div>
	);
}

/**
 * Puts a glass list back at its top when it shows other rows (`page`): of another page, whose arrows are at the end of
 * the last ones, or of another mailbox, whose tab stays in reach wherever the list is scrolled to.
 */
export function usePageTop(listRef: RefObject<HTMLElement | null>, enabled: boolean, page: string) {
	const shown = useRef(page);
	useLayoutEffect(() => {
		if (shown.current === page) return;
		shown.current = page;
		if (!enabled) return;
		// In a short window the whole column scrolls instead of the rows alone.
		const scroller = listRef.current?.closest("[data-density]");
		for (const element of [scroller, scroller?.closest("[data-selection-scope]")]) if (element) element.scrollTop = 0;
	}, [enabled, listRef, page]);
}
