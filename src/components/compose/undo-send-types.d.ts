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
	/** The composer that sent it showed the bar until the countdown ended, so the last word looks as if it said it. */
	fromComposer?: boolean;
};

export type SendingBarProps = {
	/** Present when the undo window is on, so Undo can be pressed before the server answers. */
	onUndo?: () => void;
	undoRequested: boolean;
};

export type UndoSendBarProps = {
	pending: PendingUndoSend;
	onUndo: () => void;
	/**
	 * The bar is done, once: the server said what became of the message, or the user dismissed a failure. Null when
	 * there is nothing to say (it still waits to go out, or another account is signed in).
	 */
	onExpire: (toast: ComposeToastState) => void;
	/** Takes the message over once the countdown ended without an Undo on its way; without it the bar follows it. */
	onEnded?: () => void;
};

/** What `/api/send` answers for a message that went out, was scheduled or is held by the undo window. */
export type SentAnswer = { messageId?: string; scheduled?: boolean; retrying?: boolean; undoUntil?: string };
