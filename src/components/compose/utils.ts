import { authFetch } from "@/lib/auth/client";
import { D1_PRIMARY_READ_HEADER } from "@/lib/d1-session-utils";
import type { ComposeAttachment, ComposeDraft, ComposeThreading, DraftResponse } from "./types";
import type { SentAnswer } from "./undo-send-types";
import { isolateDirection } from "@/lib/bidi-utils";
import { formatOneDecimal, t } from "@/lib/i18n/translator";

/** The draft no longer exists, or is not this user's. */
export class DraftGoneError extends Error {}

/** `primary`: as it is at this moment, for a comparison with what was just saved. */
export async function fetchDraft(draftId: string, { primary = false } = {}): Promise<ComposeDraft> {
	const init = primary ? { headers: { [D1_PRIMARY_READ_HEADER]: "1" } } : undefined;
	const res = await authFetch(`/api/drafts/${draftId}`, init);
	const json = (await res.json()) as DraftResponse;

	if (!res.ok || !json.draft) {
		const Failure = res.status === 404 ? DraftGoneError : Error;
		throw new Failure(json.error ?? t("Failed to load draft"));
	}

	return json.draft;
}

export function buildSendFormData(input: {
	attachments: ComposeAttachment[];
	from: string;
	mailboxId?: string;
	subject: string;
	text: string;
	html?: string;
	to: string;
	cc?: string;
	bcc?: string;
	threading?: ComposeThreading;
	/** Draft whose stored attachments should be sent with the message. */
	draftId?: string | null;
	scheduledAt?: Date | null;
	/** Write with Kite inserted text into this message; the writing style profile does not learn from it. */
	aiAssisted?: boolean;
	/** Addresses that bounced or complained before, which the user agreed to send to anyway. */
	confirmedSuppressed?: readonly string[];
}): FormData {
	const form = new FormData();
	form.set("from", input.from);
	form.set("to", input.to);
	if (input.cc) form.set("cc", input.cc);
	if (input.bcc) form.set("bcc", input.bcc);
	form.set("subject", input.subject);
	form.set("text", input.text);
	if (input.html) form.set("html", input.html);
	if (input.mailboxId) form.set("mailboxId", input.mailboxId);
	if (input.threading?.inReplyTo) form.set("inReplyTo", input.threading.inReplyTo);
	if (input.threading?.references) form.set("references", input.threading.references);
	if (input.threading?.threadId) form.set("threadId", input.threading.threadId);
	if (input.draftId) form.set("draftId", input.draftId);
	if (input.scheduledAt) form.set("scheduledAt", input.scheduledAt.toISOString());
	if (input.aiAssisted) form.set("aiAssisted", "true");
	for (const address of input.confirmedSuppressed ?? []) form.append("confirmedSuppressed", address);
	for (const attachment of input.attachments) {
		form.append("attachments", attachment.file);
	}
	return form;
}

type SendResult = SentAnswer & {
	error?: unknown;
	code?: string;
	addresses?: unknown;
	missing?: string[];
	/** With an error status: the message has certainly not gone out. */
	notSent?: boolean;
};

/**
 * Asks the server to send; `status` is 0 when no answer came, or one that cannot be read. When it was not `ok`, `reason`
 * says why the message was not sent, or is null when it may have been sent all the same: a failing server, or a proxy
 * that stopped waiting (408), does not know, unless the server says that it does (`notSent`).
 */
export async function postSend(
	body: FormData,
): Promise<{ ok: boolean; status: number; data: SendResult; reason: string | null }> {
	try {
		const res = await authFetch("/api/send", { method: "POST", body });
		const data = (await res.json()) as SendResult;
		const known = (res.status < 500 && res.status !== 408) || data.notSent === true;
		const reason = typeof data.error === "string" ? data.error : t("Send failed");
		return { ok: res.ok, status: res.status, data, reason: known ? reason : null };
	} catch {
		return { ok: false, status: 0, data: {}, reason: null };
	}
}

export function formatAttachmentSize(size: number): string {
	if (size < 1024) return isolateDirection(t("{amount} B", { amount: size }));
	if (size < 1024 * 1024) return isolateDirection(t("{amount} KB", { amount: Math.ceil(size / 1024) }));
	return isolateDirection(t("{amount} MB", { amount: formatOneDecimal(size / (1024 * 1024)) }));
}

export function applyMailboxSignature(
	text: string,
	previousSignature: string | null | undefined,
	nextSignature: string | null | undefined,
): string {
	const previousBlock = formatSignatureBlock(previousSignature);
	const nextBlock = formatSignatureBlock(nextSignature);
	if (previousBlock && text.includes(previousBlock)) {
		return text.replace(previousBlock, nextBlock);
	}
	if (!nextBlock || text.includes(nextBlock)) return text;
	if (!text) return nextBlock;
	if (/^\s*[^\n]+ wrote:\n>/i.test(text)) return `${nextBlock}${text}`;
	return `${text}${nextBlock}`;
}

function formatSignatureBlock(signature: string | null | undefined): string {
	const value = signature?.trim() ?? "";
	return value ? `\n\n${value}` : "";
}
