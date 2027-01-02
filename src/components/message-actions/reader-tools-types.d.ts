import type { Dispatch, ReactNode, SetStateAction } from "react";
import type { BulkMessageAction } from "@/app/api/messages/bulk/types";
import type { MoveMessageActionItem, ReplyMode } from "./types";

/** What the reader's toolbar actions need, in either design. */
export type ReaderToolsProps = {
	glass: boolean;
	isMobile: boolean;
	shortcutsEnabled: boolean;
	/** A toolbar action that may move into "More actions". */
	slot: (id: string, node: ReactNode) => ReactNode;
	/** One that always stays. */
	fixedSlot: (node: ReactNode, id?: string) => ReactNode;
	/** A draft is continued, never answered. */
	draft: boolean;
	answerDisabled: boolean;
	onReply: (mode: ReplyMode) => void;
	/** Whether the row has a Forward of its own; otherwise it is in "More actions". */
	forwardable: boolean;
	canForward: boolean;
	onForward: () => void;
	messageId: string;
	status: string;
	manageDisabled: boolean;
	snoozable: boolean;
	onAction: (action: BulkMessageAction) => void;
	/** Delete forever in Trash and Spam, a move to Trash elsewhere. */
	trash: { forever: boolean; label: string; run: () => void };
};

export type ReaderActionState = {
	pendingAction: BulkMessageAction | "unsubscribe" | "block" | null;
	setPendingAction: Dispatch<SetStateAction<ReaderActionState["pendingAction"]>>;
	error: string | null;
	setError: Dispatch<SetStateAction<string | null>>;
};

/** What the reader's "More actions" needs. */
export type ReaderMoreMenuProps = {
	/** Whether a toolbar action moved into the menu because the row had no room for it. */
	overflowed: (id: string) => boolean;
	messageId: string;
	mailboxId: string | null;
	status: string;
	direction: "inbound" | "outbound";
	read: boolean;
	disabled: boolean;
	/** Reply, reply all and forward: off while busy and for mail the user may only read. */
	answerDisabled: boolean;
	archiveDisabled: boolean;
	manageDisabled: boolean;
	canReplyAll: boolean;
	canForward: boolean;
	hasUnsubscribeUrl: boolean;
	moveActions: MoveMessageActionItem[];
	onReply: (mode: ReplyMode) => void;
	onForward: () => void;
	onAction: (action: BulkMessageAction, folderId?: string) => void;
	onReportPhishing: () => void;
	onUnsubscribe: () => void;
	onBlock: () => void;
	onClose: () => void;
};
