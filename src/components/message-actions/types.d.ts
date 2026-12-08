import type { BulkMessageAction } from "@/app/api/messages/bulk/types";
import type { Message, MessageDirection } from "@/hooks/types";
import type { LucideIcon } from "lucide-react";
import type { MailingListInfo } from "@/lib/email/mailing-list-types";
import type { ThreadSummaryController } from "@/components/messages/thread-summary-types";
import type { ReaderPrint } from "@/components/messages/print/print-menu-types";
import type { MessageTranslateMenu } from "@/components/messages/message-translation-types";
import type { ReaderActionState } from "./reader-tools-types";

export type MessageActionsProps = {
	/** Held by the reader where these actions can move between two places; otherwise they hold it themselves. */
	actionState?: ReaderActionState;
	messageId: string;
	mailboxId: string | null;
	senderAddress: string;
	direction: MessageDirection;
	status: string;
	read: boolean;
	unsubscribeUrl?: string | null;
	/** With `oneClick`, Unsubscribe sends the signed RFC 8058 one-click POST instead of opening the link. */
	mailingList?: MailingListInfo | null;
	subject?: string | null;
	bodyText?: string | null;
	ownAddress?: string | null;
	/** Every address the mailbox can send as; used to drop "me" from reply-all. */
	ownAddresses?: string[];
	/** Recipient and threading headers of the message being acted on. */
	message?: ReplyableMessage;
	/** Needed by Forward, which quotes the original header block. */
	messageMeta?: Pick<Message, "id" | "subject" | "createdAt">;
	bodyHtml?: string | null;
	/** Summarize the conversation, from the overflow menu. */
	summary?: ThreadSummaryController;
	/** Shows "Summarize this message" in the overflow menu when the message can be summarised. */
	onSummarizeMessage?: () => void;
	/** Shows Translate in the overflow menu where the message can be translated. */
	translate?: MessageTranslateMenu;
	/** Print and Download PDF in the overflow menu, and Ctrl/Cmd+P. */
	print?: ReaderPrint;
	/** The conversation's notes, from the overflow menu. */
	notes?: ReaderNotesAction;
};

export type ReaderNotesAction = {
	/** "2 notes" or "Add a note". */
	label: string;
	onOpen: () => void;
};

export type ForwardDraftInput = {
	mailboxId: string | null;
	ownAddress?: string | null;
	message: ReplyableMessage & Pick<Message, "id" | "subject" | "createdAt">;
	bodyText?: string | null;
	bodyHtml?: string | null;
};

export type SingleMessageAction = BulkMessageAction | "reply" | "replyAll" | "forward";

export type ReplyMode = "reply" | "replyAll";

export type ReplyableMessage = Pick<
	Message,
	"direction" | "fromAddr" | "toAddr" | "ccAddr" | "providerMessageId" | "references" | "threadId"
>;

export type ReplyRecipients = {
	to: string[];
	cc: string[];
};

export type ReplyDraftInput = {
	mailboxId: string | null;
	senderAddress: string;
	ownAddress?: string | null;
	subject?: string | null;
	bodyText?: string | null;
	bodyHtml?: string | null;
	sentAt?: string | null;
	recipients: ReplyRecipients;
	threading?: {
		inReplyTo: string | null;
		references: string | null;
		threadId: string | null;
	};
};

export type TrashSenderRuleInput = {
	mailboxId: string;
	senderAddress: string;
};

export type BlockMessageContactInput = {
	mailboxId: string;
	senderAddress: string;
};

export type MoveMessageActionItem = {
	action: BulkMessageAction;
	label: string;
	icon: LucideIcon;
};
