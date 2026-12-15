"use client";

import { MessageSplitLayout } from "@/components/messages/message-split-layout";
import { starredFolderConfig } from "@/components/messages/message-folder-configs";

export default function StarredLayout() {
	return <MessageSplitLayout config={starredFolderConfig} />;
}
