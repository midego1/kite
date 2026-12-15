"use client";

import clsx from "clsx";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import type { ListSection } from "./message-list-sections-utils";
import type { MessageListPagerState } from "./message-list-pager-types";
import { useT } from "@/lib/i18n/use-t";

/**
 * "1 - 25 of 308" and the previous/next arrows. It shares a row with the first section label (or stands alone
 * in a slim row when the list has none), so it is as small as a label row: 28 px arrows, never shrunk.
 */
function ListPager({ pager }: { pager: MessageListPagerState }) {
	const t = useT();
	return (
		<div className="flex shrink-0 items-center gap-0.5 text-neutral-500">
			<span className="whitespace-nowrap px-1 text-xs text-neutral-500">
				{t("{start} - {end} of {total}", pager.range)}
			</span>
			<Tooltip label={t("Previous page")}>
				<Button
					variant="ghost"
					size="sm"
					disabled={!pager.canPrevious}
					onClick={pager.previous}
					aria-label={t("Previous page")}
					className="h-7 w-7 p-0"
				>
					<ChevronLeft className="h-4 w-4 rtl:-scale-x-100" />
				</Button>
			</Tooltip>
			<Tooltip label={t("Next page")}>
				<Button
					variant="ghost"
					size="sm"
					disabled={!pager.canNext}
					onClick={pager.next}
					aria-label={t("Next page")}
					className="h-7 w-7 p-0"
				>
					<ChevronRight className="h-4 w-4 rtl:-scale-x-100" />
				</Button>
			</Tooltip>
		</div>
	);
}

/** The glass design's surface for the line (glass-list.css). A child, since a container query cannot style its own box. */
function BarSurface() {
	return <span aria-hidden="true" data-list-bar-surface="" />;
}

const PAGER_BOX = "flex items-center bg-white px-5 text-sm text-neutral-500";

/** No section label to share a row with: a slim row that stays at the top while the list scrolls. */
function ListPagerRow({ pager }: { pager: MessageListPagerState }) {
	return (
		<div role="listitem" data-list-bar="" className={clsx(PAGER_BOX, "sticky top-0 z-20 h-8 justify-end")}>
			<BarSurface />
			<ListPager pager={pager} />
		</div>
	);
}

/** The section's label with its count, as text that sits in the header line. */
function SectionLabelText({ section }: { section: ListSection }) {
	return (
		<>
			{section.label}
			{section.count !== null && <span className="ms-2">[{section.count}]</span>}
		</>
	);
}

/**
 * Decorative: the rows carry everything, and a list may only hold list items. The label of a paged list with a
 * single section is drawn by the pager's own header line (`PagerSlot`) instead, so the two are one row.
 */
export function ListSectionLabel({ section, withPager }: { section: ListSection; withPager: boolean }) {
	if (!section.label || withPager) return null;
	return (
		<div role="presentation" className="px-5 pb-1 pt-3 text-sm text-neutral-500 first:pt-1">
			<p aria-hidden="true" className="min-w-0 truncate">
				<SectionLabelText section={section} />
			</p>
		</div>
	);
}

/**
 * The header line of a list with one labelled section: that label and the pager in one row that stays at the top
 * while the list scrolls. It is a row of the list, so nothing floats over the first message.
 */
function LabelledPagerRow({ pager, section }: { pager: MessageListPagerState; section: ListSection }) {
	return (
		<div role="listitem" data-list-bar="" className={clsx(PAGER_BOX, "sticky top-0 z-20 min-h-8 gap-2")}>
			<BarSurface />
			<p aria-hidden="true" className="min-w-0 flex-1 truncate">
				<SectionLabelText section={section} />
			</p>
			<ListPager pager={pager} />
		</div>
	);
}

/** The list's pager: in the row of the label that names every row, else a slim row of its own. */
export function PagerSlot({ pager, section }: { pager: MessageListPagerState; section: ListSection | undefined }) {
	return section?.label ? <LabelledPagerRow pager={pager} section={section} /> : <ListPagerRow pager={pager} />;
}
