"use client";

import clsx from "clsx";
import type { ReactNode } from "react";
import { READER_TOOLBAR_SPACER_ATTR } from "@/components/message-actions/use-reader-toolbar-overflow";
import { MessageReadingHeaderButton } from "@/components/messages/message-reading-header-button";

/**
 * The reader's toolbar. The classic row is navigation, then the actions at the end. The glass one starts with the
 * actions and ends with previous and next; on a phone its actions move to a bar at the bottom of the reader.
 */
export function ReaderBar({
	glass,
	actionsBelow,
	navigation,
	actions,
}: {
	glass: boolean;
	actionsBelow: boolean;
	navigation: ReactNode;
	actions: ReactNode;
}) {
	/* On a phone the classic toolbar takes this space itself (message-actions.tsx is `max-md:flex-1` there). On
	desktop its width is the room the toolbar may still use (use-reader-toolbar-overflow.ts). */
	const spacer = <span {...{ [READER_TOOLBAR_SPACER_ATTR]: "" }} className="min-w-0 flex-1 max-md:hidden" />;
	return (
		<div
			className={clsx(
				"glass-reader-bar @container sticky top-0 z-40 flex min-h-14 items-center gap-1 border-b border-neutral-200 bg-white px-3",
				// A classic phone row: back, newer, older and five tools, each 44px, in 375px.
				!glass && "max-md:gap-0 max-md:px-0.5",
			)}
		>
			<MessageReadingHeaderButton />
			{glass ? (
				<>
					{!actionsBelow && actions}
					{spacer}
					{navigation}
				</>
			) : (
				<>
					{navigation}
					{spacer}
					{actions}
				</>
			)}
		</div>
	);
}
