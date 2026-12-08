import type { InlineOptions } from "./compose-context";

/** A composer someone asked for: a new message (`draftId` null) or a draft. */
export type OpenRequest = { draftId: string | null; options?: InlineOptions };

export type SendHold = {
	/** Names a draft being sent, which stays closed unless the send fails. */
	draft: (draftId: string | null) => void;
	/** The server answered (or the send was taken back first, which counts as not accepted). Once only. */
	done: (accepted: boolean) => void;
};
