import type { ClosedMessage } from "./closed-message-types";
import type { InlineOptions } from "./compose-context";

/** A reply or forward whose draft was made while the person may have gone on with something else (late-reply.ts). */
export type LateReply = {
	/** Asked right before it opens, once. When it is not wanted any more its draft is deleted. */
	mayOpen: () => boolean;
	/** It will not open: its draft is deleted, unless it is the draft asked for in its place (`replacedBy`). */
	drop: (replacedBy?: string | null) => void;
};

/** A composer someone asked for: a new message (`draftId` null), a draft, or a message kept when its composer closed. */
export type OpenRequest = {
	draftId: string | null;
	options?: InlineOptions;
	closed?: ClosedMessage;
	/** What takes the focus when a composer opened from a notice closes. */
	returnTo?: HTMLElement | null;
	/** Set for a reply, which opens only while nothing else was started; without it the composer opens in any case. */
	late?: LateReply;
};

export type SendHold = {
	/** Names a draft being sent, which stays closed unless the send fails. */
	draft: (draftId: string | null) => void;
	/**
	 * The server answered, once only. `accepted`: a composer asked for meanwhile opens. `sent`: the drafts are gone for
	 * good; that is also so for a send taken back before its answer, which is not accepted.
	 */
	done: (accepted: boolean, sent?: boolean) => void;
};
