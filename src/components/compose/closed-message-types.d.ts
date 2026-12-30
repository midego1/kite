import type { ComposeAttachment, ComposeDraft } from "./types";

/** A closed composer's message that its draft does not hold. */
export type ClosedMessage = {
	/** Of this copy, not of the draft: a message that was never saved has no draft. */
	key: string;
	/** Whose it is (`tabAccount`). */
	account: string | null;
	draftId: string | null;
	/** What the composer held, in the shape a stored draft is opened from. */
	draft: ComposeDraft;
	/** Files that are not on the draft yet. */
	files: ComposeAttachment[];
	scheduledAt: Date | null;
	/** Write with Kite wrote part of it, which its draft may not know yet. */
	aiAssisted: boolean;
	/** When its composer closed, as `performance.now()`. */
	closedAt: number;
};
