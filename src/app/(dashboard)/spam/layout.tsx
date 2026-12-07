"use client";

import { spamFolderConfig } from "@/components/messages/message-folder-configs";
import { MessageSplitLayout } from "@/components/messages/message-split-layout";

export default function SpamLayout() {
	return <MessageSplitLayout config={spamFolderConfig} />;
}
