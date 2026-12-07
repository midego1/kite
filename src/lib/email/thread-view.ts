import { and, asc, eq, inArray, isNull, ne, notInArray, or } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { queryInChunks } from "@/db/chunk-utils";
import { getDb } from "@/db";
import { messageColumnsWithoutBodies, withStoredBodies } from "@/lib/messages/body-batches";
import { messageAttachments, messages } from "@/db/schema";
import { getContactAvatarMap, getContactDisplayNameMap } from "@/lib/contacts/service";
import { getPartyDisplayName } from "@/lib/contacts/utils";
import { getFirstEmailAddressEntry, normalizeEmailAddress } from "@/lib/email/address";
import { loadMessageBodies, offloadedMessageIds } from "@/lib/email/bodies";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { isHiddenDraft } from "@/lib/messages/draft-privacy-utils";
import type { SessionUser } from "@/lib/auth/types";
import { SCREENING_STATUS } from "@/lib/screener/screener-utils";
import { loadMessageVia } from "@/lib/external-accounts/via";

/**
 * The conversation a message belongs to: every stored message in the same
 * mailbox sharing its thread id, oldest first. Drafts and trashed messages are
 * left out, matching what threaded clients show, and so are spam and held mail
 * other than the message being opened. Bodies come along so the
 * reader can expand any message without another round trip.
 */
/** The R2 key is an internal pointer and never leaves the server. */
function withoutRawKey<T extends { rawR2Key: string | null }>(row: T): Omit<T, "rawR2Key"> {
	const copy: Partial<T> = { ...row };
	delete copy.rawR2Key;
	return copy as Omit<T, "rawR2Key">;
}

/**
 * Not found, without waiting for reads started next to the check that decided it: their outcome no longer matters,
 * so a failure among them is neither waited for nor left unhandled (as when they ran after the check).
 */
function notFound(started: readonly Promise<unknown>[]): null {
	for (const promise of started) promise.catch(() => {});
	return null;
}

export async function getMessageThreadForUser(env: CloudflareEnv, user: SessionUser, messageId: string) {
	const db = getDb(env);
	// The opened message and its conversation in one wave: the conversation is found through the opened row itself.
	const opened = alias(messages, "opened");
	const messageLoad = db
		.select({
			mailboxId: messages.mailboxId,
			userId: messages.userId,
			threadId: messages.threadId,
			status: messages.status,
		})
		.from(messages)
		.where(eq(messages.id, messageId))
		.limit(1);
	const conversationLoad = db
		.select(messageColumnsWithoutBodies)
		.from(messages)
		.innerJoin(
			opened,
			and(
				eq(opened.id, messageId),
				or(
					// A message outside any conversation is shown on its own, whatever its status.
					and(isNull(opened.threadId), eq(messages.id, opened.id)),
					and(
						eq(messages.mailboxId, opened.mailboxId),
						eq(messages.threadId, opened.threadId),
						notInArray(messages.status, ["draft", "trash"]),
						// Held replies stay in the Screener; the opened message is shown even when it is one.
						or(ne(messages.status, SCREENING_STATUS), eq(messages.id, messageId)),
						// So does spam (upstream Mailflare #223): a forged reply must not sit among the real ones.
						or(ne(messages.status, "spam"), eq(messages.id, messageId)),
					),
				),
			),
		)
		.orderBy(asc(messages.createdAt))
		.limit(200);
	// Drizzle runs a query only when it is awaited, so both are awaited together. The message decides first: a
	// failed lookup fails the request, and a message that is not found answers null whatever the conversation read
	// did, as when the conversation was read after it.
	const [messageRead, conversationRead] = await Promise.allSettled([messageLoad, conversationLoad]);
	if (messageRead.status === "rejected") throw messageRead.reason;
	const [message] = messageRead.value;
	if (!message?.mailboxId || isHiddenDraft(message, user.id)) return null;
	if (conversationRead.status === "rejected") throw conversationRead.reason;
	const listed = conversationRead.value;

	// Everything else the reader shows needs only the conversation's ids and addresses, so it is read next to the
	// access check; nothing of it is returned, and no body object is read, unless the check passes.
	const ids = listed.map((row) => row.id);
	const accessLoad = getMailboxAccessLevel(db, user, message.mailboxId);
	const storedLoad = withStoredBodies(db, listed);
	const offloadedLoad = offloadedMessageIds(env, ids);
	const attachmentLoad = queryInChunks(ids, (chunk) =>
		db
			.select({
				id: messageAttachments.id,
				messageId: messageAttachments.messageId,
				filename: messageAttachments.filename,
				type: messageAttachments.contentType,
				size: messageAttachments.size,
				disposition: messageAttachments.disposition,
				contentId: messageAttachments.contentId,
			})
			.from(messageAttachments)
			.where(inArray(messageAttachments.messageId, chunk)),
	);
	const contactLoad = getContactDisplayNameMap(
		env,
		message.userId,
		listed.flatMap((row) => [row.fromAddr, getFirstEmailAddressEntry(row.toAddr)]),
	);
	const avatarLoad = getContactAvatarMap(
		env,
		message.userId,
		listed.map((row) => row.fromAddr),
	);
	const viaLoad = loadMessageVia(env, listed);
	const rest = [storedLoad, offloadedLoad, attachmentLoad, contactLoad, avatarLoad, viaLoad];
	const access = await accessLoad.catch((error) => {
		notFound(rest);
		throw error;
	});
	if (!access?.canRead) return notFound(rest);
	const [stored, offloaded, attachmentRows, contactMap, contactAvatarMap, via] = await Promise.all([
		storedLoad,
		offloadedLoad,
		attachmentLoad,
		contactLoad,
		avatarLoad,
		viaLoad,
	]);
	const rows = await loadMessageBodies(env, stored, { offloaded });

	const attachmentsByMessage = new Map<string, typeof attachmentRows>();
	for (const attachment of attachmentRows) {
		const list = attachmentsByMessage.get(attachment.messageId) ?? [];
		list.push(attachment);
		attachmentsByMessage.set(attachment.messageId, list);
	}

	return {
		threadId: message.threadId,
		messages: rows.map((row) => {
			const firstTo = getFirstEmailAddressEntry(row.toAddr);
			return {
				...withoutRawKey(row),
				fromContactName: getPartyDisplayName(row.fromAddr, contactMap.get(normalizeEmailAddress(row.fromAddr))),
				fromContactHasAvatar: contactAvatarMap.get(normalizeEmailAddress(row.fromAddr)) ?? false,
				toContactName: getPartyDisplayName(firstTo, contactMap.get(normalizeEmailAddress(firstTo))),
				attachments: attachmentsByMessage.get(row.id) ?? [],
				...(via.has(row.id) ? { via: via.get(row.id) } : {}),
			};
		}),
	};
}
