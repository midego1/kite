import type { ReactNode } from "react";
import type { ThreadMessage } from "@/hooks/types";
import type { TranslationAvailability } from "./message-translation-types";
import type { SenderAuthWarning } from "./sender-auth-warning-types";

export type ConversationThreadProps = {
	/** The message the reader is currently viewing; it is rendered by the page, not here. */
	currentMessageId: string;
	/** Which side of the current message to render. */
	position: "before" | "after";
	messages: ThreadMessage[];
	mailboxId: string | null;
	currentAccountName?: string;
	ownAddress?: string | null;
	ownAddresses?: string[];
	latestMessagesFirst: boolean;
	expandedAll: boolean;
	onExpandedAllChange: (expanded: boolean) => void;
	showFullRecipientAddresses?: boolean;
	/** Messages whose remote images the reader was asked to show; kept by the page so Print follows them too. */
	remoteImagesShownIds: ReadonlySet<string>;
	onShowRemoteImages: (messageId: string) => void;
	/** Whether the messages of this mailbox can be translated right now. */
	translationAvailability?: TranslationAvailability;
};

export type ConversationMessageCardProps = {
	message: ThreadMessage;
	mailboxId: string | null;
	currentAccountName?: string;
	ownAddress?: string | null;
	ownAddresses?: string[];
	defaultExpanded?: boolean;
	showFullRecipientAddresses?: boolean;
	remoteImagesShown: boolean;
	onShowRemoteImages: () => void;
	translationAvailability?: TranslationAvailability;
};

/** The line above an earlier or later message, folded or open, in either design. */
export type ConversationLineProps = {
	message: ThreadMessage;
	sender: string;
	read: boolean;
	expanded: boolean;
	onToggle: () => void;
	warning: SenderAuthWarning | null;
	attachmentCount: number;
	mailboxId: string | null;
	fullRecipientAddresses: boolean;
	/** The message's star and, once open, its menu. */
	actions: ReactNode;
};

export type UseMessageThreadResult = {
	messages: ThreadMessage[];
	loading: boolean;
};
