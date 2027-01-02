export type OutgoingMessage = {
	/** The request goes out now, for the message of draft `draftId`, and the composer was emptied. */
	leaves(draftId: string | null): void;
	/** The server took the message; returns the draft to delete. */
	accepted(): string | null;
	/** It did not. When `kept`, the draft queue already holds the message's draft and must not be reset. */
	refused(): { draftId: string | null; kept: boolean };
	/** Nothing is sent after all. */
	forget(): void;
};
