"use client";

import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import { useLayoutEffect, useState } from "react";
import { BootStep } from "@/components/boot-step";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { wantCountsBreakdown } from "@/hooks/utils";
import { useIsCompactWidth } from "@/components/sidebar-mobile-utils";
import { UpdateReaderHostContext } from "@/components/update-notice-store";
import { ListLayoutContext } from "./client-message-open";
import { MessageFolderTitle } from "./message-folder-title";
import { useRowLookupHolder } from "./open-row-context";
import { ReaderPane, useUpdateReader } from "./reader-pane";
import type { MessageListVisibility, MessageSplitLayoutProps } from "./types";
import { useLeaveOpenMessage } from "./use-leave-open-message";
import { folderTitle } from "./utils";
import { openIdFromPath } from "./message-range-selection-utils";

/**
 * The lanes are a chunk of their own, loaded the first time Side by side is on, so the list view never downloads them.
 * The inline `typeof window` check is what lets the server build drop the chunk; a helper around `import()` would not.
 */
const MailboxLanes = dynamic(
	() =>
		typeof window === "undefined"
			? new Promise<never>(() => {})
			: import("./mailbox-lanes").then((module) => module.MailboxLanes),
	{ ssr: false, loading: () => <div className="glass-lanes-area" aria-busy="true" /> },
);

/**
 * The mailboxes side by side: from 1200px the lanes with the reader as a narrower right column, which the reader's own
 * button can widen over the lanes; below that an open message takes the lanes' place, with a Back button.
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
	// The lane heads' numbers ride on the first counts request of the page, before the lanes' chunk has arrived.
	const { mailboxScope } = useSelectedMailbox();
	useLayoutEffect(() => wantCountsBreakdown(mailboxScope, config.folder), [mailboxScope, config.folder]);
	const narrow = useIsCompactWidth();
	const [lanesHidden, setLanesHidden] = useState(false);
	const open = !!visibleMessageId || updateReaderOpen;
	const lanesShown = narrow ? !open : !(open && lanesHidden);
	const readerShown = !narrow || open;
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
