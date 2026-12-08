import type { Dispatch, ReactNode, SetStateAction } from "react";
import type { BulkMessageAction } from "@/app/api/messages/bulk/types";
import type { MoveMessageActionItem, ReplyMode } from "./types";

/** What the reader's toolbar actions need, in either design. */
export type ReaderToolsProps = {
	isMobile: boolean;
	shortcutsEnabled: boolean;
	/** A toolbar action that may move into "More actions". */
	slot: (id: string, node: ReactNode) => ReactNode;
	/** One that always stays. */
	fixedSlot: (node: ReactNode) => ReactNode;
	/** A draft is continued, never answered. */
	draft: boolean;
	canReplyAll: boolean;
	answerDisabled: boolean;
	onReply: (mode: ReplyMode) => void;
	messageId: string;
	mailboxId: string | null;
	status: string;
	direction: "inbound" | "outbound";
	read: boolean;
	disabled: boolean;
	manageDisabled: boolean;
	snoozable: boolean;
	moveActions: MoveMessageActionItem[];
	onAction: (action: BulkMessageAction, folderId?: string) => void;
	/** Delete forever in Trash and Spam, a move to Trash elsewhere. */
	trash: { forever: boolean; label: string; run: () => void };
	notes: ReactNode;
};

export type ReaderActionState = {
	pendingAction: BulkMessageAction | "unsubscribe" | "block" | null;
	setPendingAction: Dispatch<SetStateAction<ReaderActionState["pendingAction"]>>;
	error: string | null;
	setError: Dispatch<SetStateAction<string | null>>;
};
