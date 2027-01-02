const LEARN_REST_KIND = "spam.learn_rest";

/** A spam report that learned from the text of a mail alone, because its HTML was out of reach. */
export type LearnRestMessage = {
	kind: typeof LEARN_REST_KIND;
	messageId: string;
	/** When it was reported (epoch milliseconds). */
	since: number;
};

export function learnRestMessage(messageId: string, since: number): LearnRestMessage {
	return { kind: LEARN_REST_KIND, messageId, since };
}

export function isLearnRestMessage(payload: unknown): payload is LearnRestMessage {
	const message = payload as Partial<LearnRestMessage> | null;
	return (
		typeof message === "object" &&
		message?.kind === LEARN_REST_KIND &&
		typeof message.messageId === "string" &&
		typeof message.since === "number"
	);
}
