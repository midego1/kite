"use client";

import { useSelectedMailbox } from "@/components/mailbox-provider";
import { useMessageCounts } from "@/hooks/use-message-counts";
import type { MessageFolderConfig } from "./types";
import { useEmailPageTitle } from "./use-email-page-title";
import { ALL_MAILBOXES_LABEL, folderTitle, getMailboxAddress } from "./utils";
import { useT } from "@/lib/i18n/use-t";

/** Owns the folder title when a single-column message has no mounted list. */
export function MessageFolderTitle({ config }: { config: MessageFolderConfig }) {
	const t = useT();
	const { selectedMailbox, allMailboxes, mailboxScope, isLoading } = useSelectedMailbox();
	const { ownCounts: counts } = useMessageCounts(mailboxScope, !isLoading);
	const count = config.folderId ? counts.customFolders[config.folderId] : counts.folders[config.folder];
	useEmailPageTitle(
		{
			location: folderTitle(config),
			total: count?.total ?? 0,
			unread: count?.unread ?? 0,
			emailAddress: allMailboxes ? t(ALL_MAILBOXES_LABEL) : getMailboxAddress(selectedMailbox),
		},
		isLoading,
	);
	return null;
}
