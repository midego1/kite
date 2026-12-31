import { withoutFilePictures } from "@/lib/email/draft-version";
import type { ClosedMessage } from "./closed-message-types";
import type { ComposeAttachment, ComposeDraft, ComposeDraftSnapshot, ComposeStoredAttachment } from "./types";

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
		// A file stored while the composer closed can be in what it showed and among those stored since.
		attachments: composer.attachments.filter(
			({ id }, index, files) => files.findIndex((file) => file.id === id) === index,
		),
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
		saving: false,
		gone: false,
	};
}

/**
 * Whether the composer came to hold something that was not in what was sent: other words, a picture or a file more.
 * A file less is no loss, nor are its pictures, and one that was stored meanwhile is only listed elsewhere.
 */
export function holdsMore(shown: ComposeDraftSnapshot, sent: ComposeDraftSnapshot): boolean {
	const words = ({ payload: { to, cc, bcc, subject, html } }: ComposeDraftSnapshot) =>
		JSON.stringify([to, cc, bcc, subject, withoutFilePictures(html)]);
	const pictures = ({ payload }: ComposeDraftSnapshot): string[] => payload.html.match(/\bcid:[^"'\s>]+/gi) ?? [];
	const before = pictures(sent);
	if (pictures(shown).some((picture) => !before.includes(picture))) return true;
	return words(shown) !== words(sent) || shown.attachments.some(({ id }) => !sent.attachments.some((f) => f.id === id));
}

/** `message` as one of its own, without the draft that was sent: with the files of that draft this tab still has. */
export function onNoDraft(message: ClosedMessage): ClosedMessage {
	const recovered: ComposeAttachment[] = [];
	const lost: string[] = [];
	for (const { id, filename } of message.draft.attachments ?? []) {
		const file = message.originals?.get(id);
		if (file) recovered.push({ id: crypto.randomUUID(), file });
		else lost.push(filename);
	}
	return {
		...message,
		draftId: null,
		draft: { ...message.draft, id: "", attachments: [], agent: null },
		files: [...recovered, ...message.files],
		lost,
	};
}
