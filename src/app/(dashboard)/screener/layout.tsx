"use client";

import { screenerFolderConfig } from "@/components/messages/message-folder-configs";
import { MessageSplitLayout } from "@/components/messages/message-split-layout";

export default function ScreenerLayout() {
	return (
		// Its list header has the drawer's buttons, so the frame's header steps back (`shell-frame.tsx`).
		<div data-own-list-header className="contents">
			<MessageSplitLayout config={screenerFolderConfig} />
		</div>
	);
}
