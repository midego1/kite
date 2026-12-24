"use client";

import { useQuery } from "@tanstack/react-query";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import {
	CONNECTED_ACCOUNTS_QUERY_KEY,
	fetchConnectedAccounts,
} from "@/components/settings/connected-accounts/connected-accounts-utils";
import { useCurrentUser } from "@/hooks/use-current-user";
import { useMessageCounts } from "@/hooks/use-message-counts";
import type { ExternalAccountView } from "@/lib/external-accounts/types";
import type { MessageFolderConfig } from "@/components/messages/types";
import { canConnectAccounts, statusChipsInput } from "./command-center-utils";
import { folderTitle, ownFolderCount } from "@/components/messages/utils";

/**
 * Everything the command center shows, from data the mailbox loads anyway where it can: the session, the
 * mailboxes and their counts, the connected accounts
 * (the Settings page's query, shared). The admin card loads its own data (command-center-admin-card.tsx).
 */
export function useCommandCenterData(config: MessageFolderConfig) {
	const user = useCurrentUser();
	const { selectedMailbox, mailboxScope, isLoading: mailboxesLoading } = useSelectedMailbox();
	const { counts, answered } = useMessageCounts(mailboxScope, !mailboxesLoading);
	const folderCount = ownFolderCount(counts, config, answered);

	const connected = useQuery({
		queryKey: CONNECTED_ACCOUNTS_QUERY_KEY,
		queryFn: fetchConnectedAccounts,
		enabled: Boolean(user),
		staleTime: 60_000,
		retry: false,
	});

	const isAdmin = user?.role === "admin";
	const primary = isAdmin && user.isPrimaryAdmin === true;

	const chips = statusChipsInput({
		unread: folderCount?.unread,
		folderTitle: folderTitle(config),
		folderHref: config.hrefPrefix,
		held: answered ? counts.folders.screener?.total : undefined,
		screener: selectedMailbox?.screener,
	});

	const accounts: readonly ExternalAccountView[] = connected.data?.accounts ?? [];

	return {
		user,
		chips,
		/**
		 * No count of this mailbox to show yet: the tiles and the line keep their room without claiming zero. A refresh
		 * of the same mailbox leaves them in place.
		 */
		countsLoading: !answered,
		unread: chips.unread,
		accounts,
		/** The mailbox selected, null for all mailboxes; the module cards get it. */
		mailboxId: selectedMailbox?.id ?? null,
		/** Whether the user may connect accounts at all; the card is hidden when not. */
		canConnect: canConnectAccounts(connected.data),
		isAdmin,
		primary,
	};
}
