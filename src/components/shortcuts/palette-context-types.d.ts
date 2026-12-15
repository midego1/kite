import type { LucideIcon } from "lucide-react";
import type { BulkMessageAction } from "@/app/api/messages/bulk/types";
import type { ReplyMode } from "@/components/message-actions/types";
import type { MessageDirection } from "@/hooks/types";
import type { MessageKey } from "@/lib/i18n/i18n-types";

/** What decides which commands the open message offers. */
export type MessagePaletteState = {
	status: string;
	direction: MessageDirection;
	read: boolean;
	/** An action is running: nothing that changes the message is offered meanwhile. */
	busy: boolean;
	/** The mailbox is shared read-only: mail is never moved or deleted. */
	readOnly: boolean;
	/** The mailbox cannot be sent from, so the message is not answered. */
	cannotAnswer: boolean;
	canReplyAll: boolean;
	canForward: boolean;
	snoozable: boolean;
	/** Trash and Spam delete for good instead of moving to Trash. */
	deleteForever: boolean;
	hasUnsubscribeUrl: boolean;
	canPrint: boolean;
	printConversation: boolean;
	/** The Translate entry's current words; null where translation is not offered or AI is off. */
	translateLabel: string | null;
	canSummarizeMessage: boolean;
	/** Rows checked in the list beside the reader, which then owns e and #. */
	listSelectionCount: number;
	/** The glass reader binds r to "continue this draft". */
	glass: boolean;
	/** The message menu entries of enabled modules. */
	moduleSlots: readonly { id: string; label: MessageKey; icon?: string }[];
};

export type MessagePaletteSource = MessagePaletteState & {
	messageId: string;
	mailboxId: string | null;
	moveActions: { action: BulkMessageAction; label: string; icon: LucideIcon }[];
	editDraft: () => void;
	reply: (mode: ReplyMode) => void;
	forward: () => void;
	run: (action: BulkMessageAction, folderId?: string) => void;
	trash: () => void;
	unsubscribe: () => void;
	block: () => void;
	reportPhishing: () => void;
	showOriginal: () => void;
	print: () => void;
	downloadPdf: () => void;
	summarizeMessage: () => void;
	translate: () => void;
	openModuleSlot: (slotId: string) => void;
};

export type StarPaletteSource = { messageId: string; starred: boolean; toggle: () => void };

export type SummaryPaletteSource = {
	scope: "thread" | "message";
	/** Null where nothing can be summarised right now (AI off, capped, or a request running). */
	summarize: (() => void) | null;
};

export type NotesPaletteSource = { count: number; open: () => void };

export type SelectionPaletteSource = {
	count: number;
	/** The toolbar's own buttons, with their words and their off state. */
	actions: {
		id: string;
		action: BulkMessageAction;
		label: string;
		icon: LucideIcon;
		disabled: boolean;
		destructive?: boolean;
	}[];
	/** The "Move to" destinations; empty where the selection cannot be moved. */
	moveTargets: { value: BulkMessageAction; label: string; icon: LucideIcon }[];
	folders: { id: string; name: string }[];
	phishing: boolean;
	/** The glass list marks read and unread with Shift+I and Shift+U. */
	glass: boolean;
	run: (action: BulkMessageAction, folderId?: string) => void;
	clear: () => void;
};

export type TourPaletteSource = { replay: () => void };

export type PaletteSources = {
	message: MessagePaletteSource;
	star: StarPaletteSource;
	summary: SummaryPaletteSource;
	notes: NotesPaletteSource;
	selection: SelectionPaletteSource;
	tour: TourPaletteSource;
};

/** One command a context offers, before it has words, an icon and a handler. */
export type ContextCommandSpec = {
	id: string;
	/** A catalog key; absent where the words come translated from the source. */
	title?: MessageKey;
	/** Already translated words. */
	text?: string;
	/** More words the search matches, where `title` does not already give the English ones. */
	keywords?: string[];
	shortcut?: string;
};
