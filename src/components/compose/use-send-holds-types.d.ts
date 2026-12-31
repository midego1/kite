import type { ClosedMessage } from "./closed-message-types";
import type { InlineOptions } from "./compose-context";

/** A composer someone asked for: a new message (`draftId` null), a draft, or a message kept when its composer closed. */
export type OpenRequest = {
	draftId: string | null;
	options?: InlineOptions;
	closed?: ClosedMessage;
	/** What takes the focus when a composer opened from a notice closes. */
	returnTo?: HTMLElement | null;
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
