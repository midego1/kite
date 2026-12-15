import type { AttachmentContent } from "@/lib/email/attachment-types";

export interface SendRequestPayload {
	attachments?: AttachmentContent[];
	from: string;
	html?: string;
	mailboxId?: string;
	subject: string;
	text?: string;
	to: string;
	cc?: string;
	bcc?: string;
	inReplyTo?: string;
	references?: string;
	threadId?: string;
	/** Draft whose stored attachments (e.g. forwarded files) should be sent along. */
	draftId?: string;
	scheduledAt?: string;
	/** Set by the composer once Write with Kite inserted text, so the writing style profile skips this send. */
	aiAssisted?: boolean | string;
	/** Listed addresses the user confirmed after the send was refused with `SUPPRESSED_RECIPIENT`. */
	confirmedSuppressed?: string[];
}
