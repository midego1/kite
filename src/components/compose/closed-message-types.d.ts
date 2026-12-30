import type { ComposeAttachment, ComposeDraft, ComposeStoredAttachment } from "./types";

/** Which of a composer's files its draft holds: those it tried to store, those it stored, and what the draft calls them. */
export type DraftUploads = { tried: Set<string>; stored: Set<string>; rows: ComposeStoredAttachment[] };

/** The save a composer is still at when it closes, for a composer that takes the message over. */
export type ClosingSave = {
	/** Whose it is (`tabAccount`). */
	account: string | null;
	/** Resolves when that composer has nothing more on its way. */
	done: Promise<unknown>;
	settled(): boolean;
	/** The draft it saves to; null while the one it is creating has no id yet. */
	draftId(): string | null;
	uploads: DraftUploads;
	/** Starts no further save, and a draft it is still creating is deleted when it arrives. */
	cancel(): void;
};

/** A closed composer's message that its draft does not hold, or not yet. */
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
	/** Its closing save is still on its way: a composer for the draft takes these words, and nothing is said yet. */
	saving: boolean;
	/** The draft was deleted or sent somewhere else, so no save can work. */
	gone: boolean;
	closing?: ClosingSave;
};
