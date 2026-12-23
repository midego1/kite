import type { ComposeToastState } from "./compose-toast";
import type { ComposeThreading } from "./types";

export type PendingUndoSnapshot = {
	to: string[];
	cc: string[];
	bcc: string[];
	showCc: boolean;
	showBcc: boolean;
	threading: ComposeThreading | null;
	subject: string;
	html: string;
	quotedHtml: string | null;
};

export type PendingUndoSend = {
	messageId: string;
	/** Epoch milliseconds when the outbound queue releases the message. */
	until: number;
	snapshot: PendingUndoSnapshot;
};

/** A composer that stays on screen behind the bar of its own message, told how that message ended. */
export type DockedSend = {
	/** Only a mounted composer is told; otherwise the draft opens in, and the notice goes to, the page. */
	mounted: boolean;
	/** The message is a draft again. */
	undone: (draftId: string, snapshot: PendingUndoSnapshot) => void;
	/** The message went out, is gone or was dismissed, with what is to be said about it. */
	over: (toast: ComposeToastState) => void;
};

/** A message whose bar is up (undo-send-store.ts). `failed`: why the provider refused it. */
export type HeldSend = PendingUndoSend & { docked?: DockedSend; failed?: string };

export type SendingBarProps = {
	/** Present when the undo window is on, so Undo can be pressed before the server answers. */
	onUndo?: () => void;
	undoRequested: boolean;
};

export type UndoSendBarProps = {
	pending: HeldSend;
	onUndo: () => void;
	/** Send now was refused for good: the message is no longer held. */
	onFailed: (error: string) => void;
	/** The bar is done, once: the message went out (Send now answered, or the window ended), or the user dismissed a failure. */
	onExpire: (toast: ComposeToastState) => void;
};

/** What `/api/send` answers for a message that went out, was scheduled or is held by the undo window. */
export type SentAnswer = { messageId?: string; scheduled?: boolean; retrying?: boolean; undoUntil?: string };
