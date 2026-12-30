import type { BulkMessageAction } from "@/app/api/messages/bulk/types";
import type { Message, MessageDirection } from "@/hooks/types";
import type { LucideIcon } from "lucide-react";
import type { MailingListInfo } from "@/lib/email/mailing-list-types";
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
	messageMeta?: Pick<Message, "id" | "subject" | "createdAt" | "htmlBodyMissing">;
	bodyHtml?: string | null;
	/** The command palette's "Summarize this message", where the message can be summarised. */
	onSummarizeMessage?: () => void;
	/** The command palette's Translate, where the message can be translated. */
	translate?: MessageTranslateMenu;
	/** Print and Download PDF in the command palette, and Ctrl/Cmd+P. */
	print?: ReaderPrint;
};

export type ForwardDraftInput = {
	mailboxId: string | null;
	ownAddress?: string | null;
	message: ReplyableMessage & Pick<Message, "id" | "subject" | "createdAt" | "htmlBodyMissing">;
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
	/** The message that is answered, which says whether its HTML could be read. */
	original?: Pick<Message, "id" | "htmlBodyMissing"> | null;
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
