/** A message of a kept conversation: the fields named here are read by the copy, the rest is the reader's. */
export type KeptMessage = { id: string; mailboxId?: string | null } & Record<string, unknown>;

/** The reader's answer for an opened message (`/thread?detail=1`), cut down to what may be kept. */
export type KeptConversation = {
	threadId: string | null;
	messages: KeptMessage[];
	opened: { message?: KeptMessage } & Record<string, unknown>;
};

/** One kept conversation, under the user and the message it was opened by. */
export type ConversationRecord = {
	key: string;
	user: string;
	/** The build that wrote it: a conversation is only ever read by the code that wrote it. */
	build: string;
	/** `Date.now()` when the answer was asked for. */
	at: number;
	mailboxId: string | null;
	/** Every message in it: a change to one of them changes or removes the conversation. */
	messageIds: string[];
	/** The `KeptConversation` as JSON, so reading the store to write it copies text instead of building objects. */
	body: string;
};

/** What an action changes in a kept message without making the rest of its conversation untrue. */
export type KeptMessagePatch = { read?: boolean; starred?: boolean; snoozedUntil?: string | null };

/** Removes the conversations holding one of these messages, or all of them (null). */
export type ForgetChange = { type: "forget"; messageIds: readonly string[] | null };

export type ConversationChange =
	| { type: "keep"; messageId: string; conversation: KeptConversation }
	| ForgetChange
	| { type: "patch"; messageIds: readonly string[]; patch: KeptMessagePatch };
