import { withoutFilePictures } from "@/lib/email/draft-version";
import type { ClosedMessage } from "./closed-message-types";
import { headerToRecipients } from "./recipient-utils";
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

const words = ({ payload: { to, cc, bcc, subject, html } }: ComposeDraftSnapshot) =>
	JSON.stringify([to, cc, bcc, subject, withoutFilePictures(html)]);

/** Whether `shown` has a file, or a picture of one, that is not in what was sent. */
function hasMoreFiles(shown: ComposeDraftSnapshot, sent: ComposeDraftSnapshot): boolean {
	const pictures = ({ payload }: ComposeDraftSnapshot): string[] => payload.html.match(/\bcid:[^"'\s>]+/gi) ?? [];
	const before = pictures(sent);
	return (
		pictures(shown).some((picture) => !before.includes(picture)) ||
		shown.attachments.some(({ id }) => !sent.attachments.some((file) => file.id === id))
	);
}

/**
 * Whether the composer came to hold something else than what was sent: other words, a picture or a file more. A file
 * less is no loss, nor are its pictures. `shown` names only the files its draft has not taken: those are in the mail.
 */
export function holdsMore(shown: ComposeDraftSnapshot, sent: ComposeDraftSnapshot): boolean {
	return hasMoreFiles(shown, sent) || words(shown) !== words(sent);
}

/** Spaces and empty lines, as the HTML of the body writes them. */
const BLANK_HTML = /\s|&nbsp;|<\/?(?:p|div|br)>/gi;

/** Whether `after` is `before`, or that with one piece taken out; `blank` counts for nothing. */
function onlyLess(after: string, before: string, blank: RegExp): boolean {
	const [short, long] = [after, before].map((text) => text.replace(blank, ""));
	let start = 0;
	while (start < short.length && short[start] === long[start]) start += 1;
	return long.length >= short.length && long.endsWith(short.slice(start));
}

/**
 * Whether what `holdsMore` found has anything to read that was not sent, and not just a space more or words less. In
 * doubt it has: a notice too many is better than words lost.
 */
export function addsToRead(shown: ComposeDraftSnapshot, sent: ComposeDraftSnapshot): boolean {
	if (hasMoreFiles(shown, sent)) return true;
	const [now, before] = [shown.payload, sent.payload];
	const less = (["to", "cc", "bcc"] as const).every((field) => {
		const had = headerToRecipients(before[field]);
		return headerToRecipients(now[field]).every((address) => had.includes(address));
	});
	return (
		!less ||
		!onlyLess(now.subject, before.subject, /\s/g) ||
		!onlyLess(withoutFilePictures(now.html), withoutFilePictures(before.html), BLANK_HTML)
	);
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
