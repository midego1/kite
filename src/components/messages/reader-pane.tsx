"use client";

import clsx from "clsx";
import { useEffect, useRef } from "react";
import { GlassSheet } from "@/components/glass/glass-sheet";
import { UpdateNoticeReader } from "@/components/update-notice-reader";
import { closeUpdateReader, useUpdateReaderOpen } from "@/components/update-notice-store";
import { useGlassInbox } from "@/components/glass/use-glass-inbox";
import { useT } from "@/lib/i18n/use-t";
import { MessageReader } from "@/app/(dashboard)/inbox/[messageId]/message-reader";
import { ListSelectionContext } from "./list-selection-context";
import { MessageDetailNavigationProvider } from "./message-detail-navigation";
import { MessageListVisibilityContext } from "./message-list-visibility";
import { OpenRowContext } from "./open-row-context";
import { ReadingPaneEmptyState } from "./reading-pane-empty-state";
import type { ReaderPaneProps } from "./types";

/** The list and the reader are separate rounded panels on the page background, a few pixels apart. */
export const PANEL_CLASS = "rounded-xl border border-neutral-200 shadow-xs";

/**
 * "What's new" from the "Kite was updated" row takes the reader, as opening a message would: it leaves the open
 * message and ends a checkbox selection. Opening a message closes it again, and so does leaving this list
 * (`useCloseUpdateReaderOnLeave`), so it never waits in another folder's reader.
 */
export function useUpdateReader(
	selectedMessageId: string | undefined,
	visibleMessageId: string | undefined,
	leave: { leaveOpenMessage: () => void; clearSelection: () => void },
) {
	const open = useUpdateReaderOpen();
	const latest = useRef(leave);
	useEffect(() => {
		latest.current = leave;
	});
	useEffect(() => {
		if (!open) return;
		latest.current.clearSelection();
		latest.current.leaveOpenMessage();
	}, [open]);
	useEffect(() => {
		if (selectedMessageId) closeUpdateReader();
	}, [selectedMessageId]);
	return open && !visibleMessageId;
}

/**
 * Closes "What's new" when this folder's list is left. It lives in `MessageSplitLayout`, which stays mounted while
 * `v` swaps the list view and Side by side, so switching the view keeps it open.
 */
export function useCloseUpdateReaderOnLeave(listHref: string) {
	useEffect(() => closeUpdateReader, [listHref]);
}

/**
 * The reading pane: the open message, "What's new" from the update row, or the empty pane, with what the reader reads
 * from the list around it. The list view's panels and the side-by-side lanes both draw it.
 */
export function ReaderPane({
	config,
	visibility,
	selectedCount,
	visibleMessageId,
	updateReaderOpen,
	rowLookup,
	split,
}: ReaderPaneProps) {
	const open = !!visibleMessageId || updateReaderOpen;
	const t = useT();
	// Only the redrawn mail views have an empty state made for clear glass; elsewhere the classic one needs the frost.
	const glass = useGlassInbox();
	return (
		<MessageListVisibilityContext.Provider value={visibility}>
			<ListSelectionContext.Provider value={selectedCount}>
				<MessageDetailNavigationProvider config={config} messageId={visibleMessageId}>
					<OpenRowContext.Provider value={rowLookup}>
						<GlassSheet
							as="section"
							// Frosted while there is something to read, clear glass with nothing open (`glass-reader.css`).
							depth={open || !glass ? "near" : "clear"}
							data-glass-reader={split ? "split" : "single"}
							aria-label={glass ? t("Reading pane") : undefined}
							// In one column it lies on the page's own sheet.
							enabled={split}
							// A flex item of its panel: it fills the panel's height by stretching, without a percentage height to resolve.
							className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
							classicClassName={clsx("bg-white", split && PANEL_CLASS)}
						>
							{updateReaderOpen ? (
								<UpdateNoticeReader />
							) : visibleMessageId ? (
								// One reader per message, as a route segment of its own would be.
								<MessageReader key={visibleMessageId} messageId={visibleMessageId} />
							) : (
								<ReadingPaneEmptyState config={config} />
							)}
						</GlassSheet>
					</OpenRowContext.Provider>
				</MessageDetailNavigationProvider>
			</ListSelectionContext.Provider>
		</MessageListVisibilityContext.Provider>
	);
}
