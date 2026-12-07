"use client";

import { inboxFolderConfig } from "@/components/messages/message-folder-configs";
import { MessageSplitLayout } from "@/components/messages/message-split-layout";

export default function InboxLayout() {
	return <MessageSplitLayout config={inboxFolderConfig} />;
}
