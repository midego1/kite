"use client";

import { usePathname } from "next/navigation";
import { useState } from "react";
import "@/app/glass-lanes.css";
import { BootStep } from "@/components/boot-step";
import { useIsCompactWidth } from "@/components/sidebar-mobile-utils";
import { UpdateReaderHostContext } from "@/components/update-notice-store";
import { ListLayoutContext } from "./client-message-open";
import { MailboxLanes } from "./mailbox-lanes";
import { MessageFolderTitle } from "./message-folder-title";
import { useRowLookupHolder } from "./open-row-context";
import { ReaderPane, useUpdateReader } from "./reader-pane";
import type { MessageListVisibility, MessageSplitLayoutProps } from "./types";
import { useLeaveOpenMessage } from "./use-leave-open-message";
import { folderTitle } from "./utils";
import { openIdFromPath } from "./message-range-selection-utils";

/**
 * The mailboxes side by side, a chunk of its own with its stylesheet (`MessageSplitLayout` loads it the first time
 * Side by side is on, so the list view never downloads either). With nothing open the lanes have the page to
 * themselves. From 1200px an open message is a column beside them, which the reader's own button can widen over the
 * lanes; below that it takes the lanes' place, with a Back button.
 */
export function SideBySideLayout({ config }: MessageSplitLayoutProps) {
	const pathname = usePathname();
	const selectedMessageId = openIdFromPath(pathname, config.hrefPrefix);
	const { visibleMessageId, leaveOpenMessage } = useLeaveOpenMessage(selectedMessageId, config);
	const updateReaderOpen = useUpdateReader(selectedMessageId, visibleMessageId, {
		leaveOpenMessage,
		clearSelection: () => undefined,
	});
	const rowLookup = useRowLookupHolder();
	const narrow = useIsCompactWidth();
	const [lanesHidden, setLanesHidden] = useState(false);
	const open = !!visibleMessageId || updateReaderOpen;
	const lanesShown = narrow ? !open : !(open && lanesHidden);
	const readerShown = open;
	const visibility: MessageListVisibility = {
		visible: lanesShown,
		toggle: () => setLanesHidden(lanesShown),
		singleColumn: narrow,
		stacked: false,
		backHref: config.hrefPrefix,
		backLabel: folderTitle(config),
	};
	return (
		<ListLayoutContext.Provider value={config.hrefPrefix}>
			<UpdateReaderHostContext.Provider value>
				<MessageFolderTitle config={config} />
				<div
					className="glass-lanes-layout"
					// Panes of its own, so the page is not a sheet; a message alone in one column lies on the page's sheet.
					data-reading-pane={lanesShown || !narrow ? "lanes" : undefined}
				>
					{/* Hidden rather than unmounted while a message takes their place, as the list is: the open row's
					conversation, the v key and a mailbox chosen in the rail stay with them. */}
					<BootStep name="message-list" />
					<MailboxLanes
						config={config}
						selectedMessageId={visibleMessageId}
						nested={open}
						hidden={!lanesShown}
						registerRowLookup={rowLookup.register}
					/>
					{readerShown && (
						<>
							<BootStep name="reading-pane" />
							<ReaderPane
								config={config}
								visibility={visibility}
								selectedCount={0}
								visibleMessageId={visibleMessageId}
								updateReaderOpen={updateReaderOpen}
								rowLookup={rowLookup.lookup}
								split={!narrow}
							/>
						</>
					)}
				</div>
			</UpdateReaderHostContext.Provider>
		</ListLayoutContext.Provider>
	);
}
