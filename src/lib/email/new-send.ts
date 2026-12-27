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
	/** Null for an immediate send, which its caller holds the claim on from the start. */
	scheduledAt: Date | null;
	insert: NewMessage["insert"];
	/** The job's insert, made once every attachment has its `storageId`. */
	jobRow(): NewMessage["insert"];
	attachments: AttachmentContent[];
};

/**
 * Removes a send while its job is in `status` (still waiting, unless the insert of an immediate one is rolled back), and
 * its message only when the job is this send's own (a caller may choose the message id). One batch, so neither stays
 * without the other. False when the job moved on: nothing is removed.
 */
async function removeSendIn(
	status: "queued" | "sending",
	env: CloudflareEnv,
	messageId: string,
	jobId: string,
): Promise<boolean> {
	const db = getDb(env);
	const job = and(eq(outboundJobs.id, jobId), eq(outboundJobs.status, status));
	const own = db.select({ id: outboundJobs.messageId }).from(outboundJobs).where(job);
	const [, removed] = await db.batch([
		db.delete(messages).where(and(eq(messages.id, messageId), inArray(messages.id, own))),
		db.delete(outboundJobs).where(job).returning({ id: outboundJobs.id }),
	]);
	return removed.length > 0;
}

/**
 * Stores a send's message, its files and its job together, or nothing of it: a message without a job could never be
 * sent or taken back. Gives each attachment the id of its stored row.
 */
export async function storeNewSend(env: CloudflareEnv, send: NewSend): Promise<void> {
	const { messageId, jobId, userId, scheduledAt, insert, jobRow, attachments } = send;
	const message: NewMessage = {
		insert,
		also: (files) => {
			files.forEach((file, index) => (attachments[index].storageId = file?.id));
			return [jobRow()];
		},
		discard: async () => void (await removeSendIn(scheduledAt ? "queued" : "sending", env, messageId, jobId)),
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
 * Removes a stored send whose queue message could not be sent, so nothing stays that could still go out after its
 * caller was told that it failed. Answers `taken-over` when somebody was faster (Send now, undo): then the send is
 * theirs, nothing is removed, and it did not fail. When the removal fails, the job goes nowhere without its queue
 * message; it can be cancelled, and is marked failed after a day.
 */
export async function dropNewSend(
	env: CloudflareEnv,
	messageId: string,
	jobId: string,
): Promise<"dropped" | "taken-over"> {
	let takenOver = false;
	await runPostDeliveryStep(`removal of the refused send ${messageId}`, async () => {
		const attachmentKeys = await messageAttachmentKeys(env, [messageId]);
		takenOver = !(await removeSendIn("queued", env, messageId, jobId));
		if (!takenOver) await deleteUnreferencedObjects(env, { attachmentKeys });
	});
	return takenOver ? "taken-over" : "dropped";
}
