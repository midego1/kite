import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "@/db";
import { messages, outboundJobs } from "@/db/schema";
import { deleteUnreferencedObjects } from "@/lib/email/attachment-storage";
import type { AttachmentContent } from "@/lib/email/attachment-types";
import { messageAttachmentKeys, storedSourceOf } from "@/lib/email/attachments";
import { attachFiles, type NewMessage } from "@/lib/email/message-files";
import { runPostDeliveryStep } from "@/lib/email/post-delivery-utils";

type NewSend = {
	messageId: string;
	jobId: string;
	userId: string;
	insert: NewMessage["insert"];
	/** The job's insert, made once every attachment has its `storageId`. */
	jobRow(): NewMessage["insert"];
	attachments: AttachmentContent[];
};

/** Removes a send's job, and the message only when that job is this send's own (a caller may choose the message id). */
async function removeSend(env: CloudflareEnv, messageId: string, jobId: string): Promise<void> {
	const db = getDb(env);
	const own = db.select({ id: outboundJobs.messageId }).from(outboundJobs).where(eq(outboundJobs.id, jobId));
	await db.batch([
		db.delete(messages).where(and(eq(messages.id, messageId), inArray(messages.id, own))),
		db.delete(outboundJobs).where(eq(outboundJobs.id, jobId)),
	]);
}

/**
 * Stores a send's message, its files and its job together, or nothing of it: a message without a job could never be
 * sent or taken back. Gives each attachment the id of its stored row.
 */
export async function storeNewSend(env: CloudflareEnv, send: NewSend): Promise<void> {
	const { messageId, jobId, userId, insert, jobRow, attachments } = send;
	const message: NewMessage = {
		insert,
		also: (files) => {
			files.forEach((file, index) => (attachments[index].storageId = file?.id));
			return [jobRow()];
		},
		discard: () => removeSend(env, messageId, jobId),
	};
	const files = attachments.map((attachment) => ({
		as: {
			filename: attachment.filename,
			contentType: attachment.type,
			disposition: attachment.disposition ?? "attachment",
			contentId: attachment.contentId ?? null,
		},
		content: attachment.content,
		readFrom: storedSourceOf(attachment),
	}));
	await attachFiles(env, { messageId, userId, message }, files);
}

/**
 * Removes a stored send whose queue message could not be sent: its caller is told that it failed, so nothing may stay
 * that could still go out. When that fails too, the job goes nowhere without its queue message; it can be cancelled,
 * and is marked failed after a day.
 */
export async function dropNewSend(env: CloudflareEnv, messageId: string, jobId: string): Promise<void> {
	await runPostDeliveryStep(`removal of the refused send ${messageId}`, async () => {
		const attachmentKeys = await messageAttachmentKeys(env, [messageId]);
		await removeSend(env, messageId, jobId);
		await deleteUnreferencedObjects(env, { attachmentKeys });
	});
}
