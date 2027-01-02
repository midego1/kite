import { hasDraftContent } from "./draft-autosave-utils";
import { headerToRecipients, recipientsToHeader } from "./recipient-utils";
import { htmlToPlainText, joinQuotedHtml, splitQuotedHtml } from "./rich-text-utils";
import type { ComposeAttachment, ComposeDraftSnapshot, ComposeThreading } from "./types";
import type { PendingUndoSnapshot } from "./undo-send-types";

/** What a draft stores of the conversation it answers. */
export function threadingFields(threading: ComposeThreading | null) {
	return {
		inReplyTo: threading?.inReplyTo ?? null,
		references: threading?.references ?? null,
		threadId: threading?.threadId ?? null,
	};
}

/** What the autosave stores for the composer's current state, or null while there is nothing to save. */
export function buildDraftSnapshot(input: {
	mailboxId: string | undefined;
	signature: string | null | undefined;
	from: string;
	loadingDraft: boolean;
	to: string[];
	cc: string[];
	bcc: string[];
	subject: string;
	html: string;
	quotedHtml: string | null;
	threading: ComposeThreading | null;
	attachments: ComposeAttachment[];
	aiAssisted: boolean;
	agentRevision: number | null;
}): ComposeDraftSnapshot | null {
	const { to, cc, bcc, subject, html, quotedHtml, threading, attachments } = input;
	const content = {
		recipients: to.length + cc.length + bcc.length,
		subject,
		quotedHtml,
		attachments: attachments.length,
		bodyText: htmlToPlainText(html),
		signature: input.signature,
	};
	if (!input.from || input.loadingDraft || !hasDraftContent(content)) return null;
	const fullHtml = joinQuotedHtml(html, quotedHtml);
	return {
		payload: {
			mailboxId: input.mailboxId,
			from: input.from,
			to: recipientsToHeader(to),
			cc: recipientsToHeader(cc),
			bcc: recipientsToHeader(bcc),
			subject,
			html: fullHtml,
			text: htmlToPlainText(fullHtml),
			...threadingFields(threading),
			aiAssisted: input.aiAssisted,
		},
		attachments,
		storeAttachments: input.agentRevision === null,
	};
}

/** What a composer gets back after a refused send: `sent`, or what was written on since the click. */
export function backInComposer(sent: PendingUndoSnapshot, later: ComposeDraftSnapshot | null): PendingUndoSnapshot {
	if (!later) return sent;
	const { payload } = later;
	const [to, cc, bcc] = [payload.to, payload.cc, payload.bcc].map(headerToRecipients);
	const { body, quoted } = splitQuotedHtml(payload.html);
	const shown = { showCc: sent.showCc || cc.length > 0, showBcc: sent.showBcc || bcc.length > 0 };
	return { ...sent, ...shown, to, cc, bcc, subject: payload.subject, html: body, quotedHtml: quoted };
}
