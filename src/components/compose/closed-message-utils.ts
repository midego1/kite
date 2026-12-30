import type { ClosedMessage } from "./closed-message-types";
import type { ComposeDraft, ComposeDraftSnapshot, ComposeStoredAttachment } from "./types";

/** What a closed composer held, as `ClosedMessage`; `snapshot` is what its next save would have written. */
export function closedMessageOf(
	{ payload, attachments: files }: ComposeDraftSnapshot,
	draftId: string | null,
	composer: {
		account: string | null;
		/** The files the draft already holds. */
		attachments: ComposeStoredAttachment[];
		/** An assistant draft's revision, so that it still goes to its review. */
		agent: { revision: number; scheduledAt: Date | null } | null;
		scheduledAt: Date | null;
		closedAt: number;
	},
): ClosedMessage {
	const draft: ComposeDraft = {
		id: draftId ?? "",
		mailboxId: payload.mailboxId ?? null,
		fromAddr: payload.from,
		toAddr: payload.to,
		ccAddr: payload.cc,
		bccAddr: payload.bcc,
		subject: payload.subject,
		htmlBody: payload.html,
		textBody: payload.text,
		inReplyTo: payload.inReplyTo,
		references: payload.references,
		threadId: payload.threadId,
		attachments: composer.attachments,
		agent: composer.agent && {
			revision: composer.agent.revision,
			origin: "chat",
			scheduledAt: composer.agent.scheduledAt?.toISOString() ?? null,
		},
	};
	return {
		key: crypto.randomUUID(),
		account: composer.account,
		draftId,
		draft,
		files,
		scheduledAt: composer.scheduledAt,
		aiAssisted: !!payload.aiAssisted,
		closedAt: composer.closedAt,
	};
}
