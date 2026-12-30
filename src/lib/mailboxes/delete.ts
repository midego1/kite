import { eq, inArray } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { getDb } from "@/db";
import { domains, mailboxes, messages } from "@/db/schema";
import { databaseState, DatabaseRestoringError, restoreIsUnderWay } from "@/lib/backups/restore-job-store";
import { isSameDatabase } from "@/lib/backups/restore-job-utils";
import { htmlBodyObjectKey } from "@/lib/email/bodies-utils";
import { messageAttachmentKeys } from "@/lib/email/attachments";
import { deleteUnreferencedObjects } from "@/lib/email/attachment-storage";
import { createLogger } from "@/lib/logger.mjs";
import type { MailboxDeletionResult, MailboxPurgeMessage } from "./delete-types";
import {
	MAILBOX_PURGE_BATCH_SIZE,
	MAILBOX_PURGE_QUEUE_BUDGET_MS,
	MAILBOX_PURGE_REQUEST_BUDGET_MS,
	R2_DELETE_BATCH_SIZE,
	chunk,
} from "./delete-utils";

async function deleteObjects(env: CloudflareEnv, keys: string[]) {
	for (const part of chunk(keys, R2_DELETE_BATCH_SIZE)) {
		try {
			await env.BUCKET.delete(part);
		} catch (error) {
			console.error(`Mailbox purge: could not delete ${part.length} stored object(s)`, error);
		}
	}
}

/**
 * Removes one batch of a mailbox's messages with their attachment rows and
 * the R2 objects behind them. Rows go first: if R2 fails afterwards the cost
 * is an orphaned object, never a message whose content is missing. Objects
 * that a message elsewhere still names (a raw shared with another mailbox, an
 * attachment a forward or a sent copy shares) stay.
 */
async function purgeMessageBatch(env: CloudflareEnv, db: AppDatabase, mailboxId: string): Promise<number> {
	const batch = await db
		.select({ id: messages.id, rawR2Key: messages.rawR2Key })
		.from(messages)
		.where(eq(messages.mailboxId, mailboxId))
		.limit(MAILBOX_PURGE_BATCH_SIZE);
	if (batch.length === 0) return 0;

	const ids = batch.map((row) => row.id);
	const attachmentKeys = await messageAttachmentKeys(env, ids);

	// Attachment rows, shared links, spam feedback and assistant rows cascade from the message.
	await db.delete(messages).where(inArray(messages.id, ids));
	await deleteUnreferencedObjects(env, {
		attachmentKeys,
		rawKeys: batch.map((row) => row.rawR2Key),
		ownedKeys: ids.map(htmlBodyObjectKey),
	});
	return batch.length;
}

async function finalizeMailboxDeletion(env: CloudflareEnv, db: AppDatabase, mailboxId: string) {
	const [mailbox] = await db
		.select({ avatarKey: mailboxes.avatarKey })
		.from(mailboxes)
		.where(eq(mailboxes.id, mailboxId))
		.limit(1);
	// Folders, aliases, sharing, spam statistics and assistant settings cascade from the mailbox.
	await db.delete(mailboxes).where(eq(mailboxes.id, mailboxId));
	await env.DB.prepare("DELETE FROM jmap_mailbox_revisions WHERE mailbox_id = ?")
		.bind(mailboxId)
		.run()
		.catch(() => undefined);
	if (mailbox?.avatarKey) await deleteObjects(env, [mailbox.avatarKey]);
}

/** A removed domain's row goes once its last mailbox has drained. */
async function deleteDomainIfEmpty(db: AppDatabase, domainId: string) {
	const [remaining] = await db
		.select({ id: mailboxes.id })
		.from(mailboxes)
		.where(eq(mailboxes.domainId, domainId))
		.limit(1);
	if (!remaining) await db.delete(domains).where(eq(domains.id, domainId));
}

const log = createLogger("mailboxes");

/** How long a deletion waits before it looks again whether a restore of the database is over. */
const RESTORE_WAIT_SECONDS = 10 * 60;

/**
 * Removes the mailbox batch by batch while there is time; the queue does the rest. A restore of the database can start
 * at any moment and make the mailbox look empty, or bring it back as one nobody deleted: then the queue goes on, which
 * waits for it and looks again (`processMailboxPurge`).
 */
async function purgeMailbox(
	env: CloudflareEnv,
	mailboxId: string,
	budgetMs: number,
	domainId?: string,
): Promise<MailboxDeletionResult> {
	const db = getDb(env);
	const deadline = Date.now() + budgetMs;
	// While the storage cannot say, the queue takes over as well: the mailbox is off already and must not stay half deleted.
	const look = () =>
		databaseState(env).catch((error: unknown) => {
			log.warn("mailbox.purge_waiting", { mailboxId, error });
			return null;
		});
	const before = await look();
	const isWhole = async () => {
		const now = await look();
		return !!before && !!now && isSameDatabase(before, now);
	};
	let deletedMessages = 0;
	let whole = before?.state === "whole";
	while (whole && Date.now() < deadline) {
		const deleted = await purgeMessageBatch(env, db, mailboxId);
		deletedMessages += deleted;
		if (deleted < MAILBOX_PURGE_BATCH_SIZE) {
			whole = await isWhole();
			if (!whole) break;
			await finalizeMailboxDeletion(env, db, mailboxId);
			if (domainId) await deleteDomainIfEmpty(db, domainId);
			return { completed: true, deletedMessages };
		}
		whole = await isWhole();
	}
	const rest: MailboxPurgeMessage = { kind: "mailbox.purge", mailboxId, ...(domainId ? { domainId } : {}) };
	await env.OUTBOUND_QUEUE.send(rest, whole ? undefined : { delaySeconds: RESTORE_WAIT_SECONDS });
	return { completed: false, deletedMessages };
}

/**
 * Deletes a mailbox together with its messages, attachments and stored
 * objects. The mailbox is disabled first, which hides it everywhere and stops
 * new deliveries; whatever does not fit in this request finishes on the queue.
 */
export async function deleteMailboxWithContents(env: CloudflareEnv, mailboxId: string): Promise<MailboxDeletionResult> {
	await getDb(env).update(mailboxes).set({ disabled: true }).where(eq(mailboxes.id, mailboxId));
	return purgeMailbox(env, mailboxId, MAILBOX_PURGE_REQUEST_BUDGET_MS);
}

/** Cleanup after a failed connection must never purge mail or a connected account, including concurrent writes. */
export async function deleteEmptyMailbox(env: CloudflareEnv, mailboxId: string): Promise<boolean> {
	const accounts = await env.DB.prepare(
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'external_accounts'",
	).first();
	const result = await env.DB.prepare(
		`DELETE FROM mailboxes WHERE id = ?
		 AND NOT EXISTS (SELECT 1 FROM messages WHERE mailbox_id = mailboxes.id)
		 ${accounts ? "AND NOT EXISTS (SELECT 1 FROM external_accounts WHERE mailbox_id = mailboxes.id)" : ""}`,
	)
		.bind(mailboxId)
		.run();
	return result.meta.changes > 0;
}

export async function processMailboxPurge(env: CloudflareEnv, payload: MailboxPurgeMessage): Promise<void> {
	// A restore empties the mailbox and fills it again: one with nothing in it now is not done, and may not be there.
	// While the storage cannot say, it waits as well: the queue would give this message up after a few errors.
	const wait = await restoreIsUnderWay(env).catch((error: unknown) => {
		log.warn("mailbox.purge_waiting", { mailboxId: payload.mailboxId, error });
		return true;
	});
	if (wait) {
		await env.OUTBOUND_QUEUE.send(payload, { delaySeconds: RESTORE_WAIT_SECONDS });
		return;
	}
	const [mailbox] = await getDb(env)
		.select({ disabled: mailboxes.disabled })
		.from(mailboxes)
		.where(eq(mailboxes.id, payload.mailboxId))
		.limit(1);
	// Re-enabling the mailbox while it drains cancels the deletion of what is left.
	if (!mailbox?.disabled) return;
	await purgeMailbox(env, payload.mailboxId, MAILBOX_PURGE_QUEUE_BUDGET_MS, payload.domainId);
}

/**
 * Deletes a domain's mailboxes the same way as deleteMailboxWithContents
 * (deleting the domain row directly would cascade to the mailboxes and leave
 * their messages behind), then the domain itself, possibly from the queue.
 */
export async function deleteDomainWithMailboxes(env: CloudflareEnv, domainId: string): Promise<MailboxDeletionResult> {
	const db = getDb(env);
	const before = await databaseState(env);
	const rows = await db.select({ id: mailboxes.id }).from(mailboxes).where(eq(mailboxes.domainId, domainId));
	// No mailbox in tables that a restore empties does not mean that there is none.
	if (before.state !== "whole" || !isSameDatabase(before, await databaseState(env)))
		// Its routing at Cloudflare may be gone by now (`removeDomainForUser`).
		throw new DatabaseRestoringError(
			"A restore of the database began meanwhile. The domain may be back without its mail routing: when the restore is done, delete it again or set up its routing.",
		);
	if (rows.length) await db.update(mailboxes).set({ disabled: true }).where(eq(mailboxes.domainId, domainId));
	const deadline = Date.now() + MAILBOX_PURGE_REQUEST_BUDGET_MS;
	let completed = true;
	let deletedMessages = 0;
	for (const row of rows) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			await env.OUTBOUND_QUEUE.send({
				kind: "mailbox.purge",
				mailboxId: row.id,
				domainId,
			} satisfies MailboxPurgeMessage);
			completed = false;
			continue;
		}
		const result = await purgeMailbox(env, row.id, remaining, domainId);
		deletedMessages += result.deletedMessages;
		if (!result.completed) completed = false;
	}
	if (completed) await db.delete(domains).where(eq(domains.id, domainId));
	return { completed, deletedMessages };
}
