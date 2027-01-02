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
	/** A docked reply shows the last word in the bars' own column; what is said after it closed looks the same. */
	inline?: boolean;
	/** Only a mounted composer is told; otherwise the draft opens in, and the notice goes to, the page. */
	mounted: boolean;
	/** The message is a draft again. */
	undone: (draftId: string, snapshot: PendingUndoSnapshot) => void;
	/** The message went out, is gone or was dismissed, with what is to be said about it. */
	over: (toast: ComposeToastState) => void;
};

/**
 * A message in the undo-send store. `failed`: why the provider refused it. `undoing`: an Undo is on its way. `ended`:
 * the countdown is over, and only its outcome is awaited. `inline`: a docked reply let go of it then.
 */
export type HeldSend = PendingUndoSend & {
	docked?: DockedSend;
	failed?: string;
	undoing?: boolean;
	ended?: boolean;
	inline?: boolean;
};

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
	/** The countdown is over; the bar goes on to find out what became of the message. */
	onEnded: () => void;
	/**
	 * The bar is done, once: the server said what became of the message, or the user dismissed a failure. Null when
	 * there is nothing to say (that is not known after a while, or another account is signed in).
	 */
	onExpire: (toast: ComposeToastState) => void;
};

/** What `/api/send` answers for a message that went out, was scheduled or is held by the undo window. */
export type SentAnswer = { messageId?: string; scheduled?: boolean; retrying?: boolean; undoUntil?: string };
