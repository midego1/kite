import { and, asc, eq, inArray, isNull, ne, notInArray, or } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { queryInChunks } from "@/db/chunk-utils";
import { getDb } from "@/db";
import { messageColumnsWithoutBodies, withStoredBodies } from "@/lib/messages/body-batches";
import { messageAttachments, messages } from "@/db/schema";
import { getContactAvatarMap, getContactDisplayNameMap } from "@/lib/contacts/service";
import { getPartyDisplayName } from "@/lib/contacts/utils";
import { getFirstEmailAddressEntry, normalizeEmailAddress } from "@/lib/email/address";
import { loadBodiesForReader, offloadedMessageIds } from "@/lib/email/bodies";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { isHiddenDraft } from "@/lib/messages/draft-privacy-utils";
import type { SessionUser } from "@/lib/auth/types";
import { SCREENING_STATUS } from "@/lib/screener/screener-utils";
import { screenerPendingRows } from "@/lib/screener/views";
import { loadMessageVia } from "@/lib/external-accounts/via";
import { findSpoofedSenderContact } from "@/lib/contacts/spoofed-sender";
import { SPOOFED_SENDER_LOOKUP_TIMEOUT_MS, settleWithin } from "@/lib/contacts/spoofed-sender-utils";
import { readerMailingList } from "@/lib/email/mailing-list-utils";
import { getMailingListHeadersFromRawR2Key } from "@/lib/email/unsubscribe";
import { loadSendStates } from "@/lib/messages/send-state";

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

/**
 * What the reader shows of the opened message beyond its row, which `GET /api/messages/[id]` used to answer: the
 * display-name check, a pending or failed send, and the list it came from. Read only with `detail`.
 */
function startOpenedDetail(
	env: CloudflareEnv,
	user: SessionUser,
	message: {
		id: string;
		userId: string;
		status: string;
		direction: string;
		fromAddr: string;
		createdAt: Date;
	},
) {
	const db = getDb(env);
	const both = Promise.all([
		loadSendStates(db, [message], user.id),
		// A failed or slow contact scan must never keep the message itself from opening.
		message.direction === "inbound"
			? settleWithin(
					findSpoofedSenderContact(env, message.userId, message.fromAddr),
					SPOOFED_SENDER_LOOKUP_TIMEOUT_MS,
					null,
					() => console.warn("Display-name contact check timed out; opening the message without it"),
				)
			: Promise.resolve(null),
	]);
	// Handled at once, so a read that fails while others are awaited is never an unhandled rejection (which ends the
	// Node runtime); awaiting it still fails the request.
	both.catch(() => undefined);
	return both;
}

/** The most messages a conversation lists. */
const CONVERSATION_LIMIT = 200;

/**
 * The detail answer: the conversation as it is without `detail` (a draft or trashed message in a conversation is not
 * part of it, so it comes back as `opened.message` instead) and what the reader shows of the opened message.
 */
function withOpened<Row extends { id: string }, SendState>(
	message: { threadId: string | null; status: string; direction: string; spamSignals: string | null },
	messageId: string,
	shown: Row[],
	found: {
		canManage: boolean;
		sendState: SendState | undefined;
		spoofedMatch: Awaited<ReturnType<typeof findSpoofedSenderContact>> | null;
		listHeaders: Awaited<ReturnType<typeof getMailingListHeadersFromRawR2Key>> | null;
	},
) {
	const { canManage, sendState, spoofedMatch, listHeaders } = found;
	const listsOpened = !message.threadId || !["draft", "trash"].includes(message.status);
	return {
		threadId: message.threadId,
		messages: (listsOpened ? shown : shown.filter((row) => row.id !== messageId)).slice(0, CONVERSATION_LIMIT),
		opened: {
			...(listsOpened ? {} : { message: shown.find((row) => row.id === messageId) }),
			...(sendState ? { sendState } : {}),
			// The matched address is the mailbox owner's own contact: a delegate without full access learns only that a
			// name matched one (as GET /api/messages/[id] answers).
			spoofedContact: spoofedMatch === null ? null : canManage ? spoofedMatch : true,
			unsubscribeUrl: listHeaders?.unsubscribeUrl ?? null,
			mailingList: readerMailingList(message, listHeaders, canManage),
		},
	};
}

export async function getMessageThreadForUser(
	env: CloudflareEnv,
	user: SessionUser,
	messageId: string,
	/**
	 * With `detail`, `opened` carries what the reader needs of the opened message beyond its row (and the row itself
	 * when the conversation leaves it out), so opening a message takes this one request.
	 */
	options: { detail?: boolean } = {},
) {
	const db = getDb(env);
	const detail = options.detail === true;
	// The opened message and its conversation in one wave: the conversation is found through the opened row itself.
	const opened = alias(messages, "opened");
	const messageLoad = db
		.select({
			mailboxId: messages.mailboxId,
			userId: messages.userId,
			threadId: messages.threadId,
			status: messages.status,
			direction: messages.direction,
			fromAddr: messages.fromAddr,
			rawR2Key: messages.rawR2Key,
			spamSignals: messages.spamSignals,
			createdAt: messages.createdAt,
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
					// A message outside any conversation is shown on its own, whatever its status, and so is the opened
					// message itself when the reader asks for it.
					detail ? eq(messages.id, opened.id) : and(isNull(opened.threadId), eq(messages.id, opened.id)),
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
		// With detail, a draft or trashed opened message comes on top of the conversation's own rows.
		.limit(detail ? CONVERSATION_LIMIT + 1 : CONVERSATION_LIMIT);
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
	// Whose sender waits for a decision, as the lists say it: such mail is never kept in the browser.
	const screenerLoad = screenerPendingRows(db, listed);
	const openedLoad = detail ? startOpenedDetail(env, user, { ...message, id: messageId }) : null;
	const rest: Promise<unknown>[] = [
		storedLoad,
		offloadedLoad,
		attachmentLoad,
		contactLoad,
		avatarLoad,
		viaLoad,
		screenerLoad,
	];
	if (openedLoad) rest.push(openedLoad);
	const access = await accessLoad.catch((error) => {
		notFound(rest);
		throw error;
	});
	if (!access?.canRead) return notFound(rest);
	const [stored, offloaded, attachmentRows, contactMap, contactAvatarMap, via, screenerPending] = await Promise.all([
		storedLoad,
		offloadedLoad,
		attachmentLoad,
		contactLoad,
		avatarLoad,
		viaLoad,
		screenerLoad,
	]);
	// Objects are read only now, once the check has passed: the bodies, and the opened message's list headers.
	const [rows, listHeaders] = await Promise.all([
		loadBodiesForReader(env, stored, { offloaded }),
		detail ? getMailingListHeadersFromRawR2Key(env, message.rawR2Key) : null,
	]);
	const [sendStates, spoofedMatch] = (await openedLoad) ?? [null, null];

	const attachmentsByMessage = new Map<string, typeof attachmentRows>();
	for (const attachment of attachmentRows) {
		const list = attachmentsByMessage.get(attachment.messageId) ?? [];
		list.push(attachment);
		attachmentsByMessage.set(attachment.messageId, list);
	}

	const shown = rows.map((row) => {
		const firstTo = getFirstEmailAddressEntry(row.toAddr);
		return {
			...withoutRawKey(row),
			fromContactName: getPartyDisplayName(row.fromAddr, contactMap.get(normalizeEmailAddress(row.fromAddr))),
			fromContactHasAvatar: contactAvatarMap.get(normalizeEmailAddress(row.fromAddr)) ?? false,
			toContactName: getPartyDisplayName(firstTo, contactMap.get(normalizeEmailAddress(firstTo))),
			attachments: attachmentsByMessage.get(row.id) ?? [],
			...(via.has(row.id) ? { via: via.get(row.id) } : {}),
			...(screenerPending.has(row.id) ? { screenerPending: true } : {}),
		};
	});
	if (!detail) return { threadId: message.threadId, messages: shown };
	return withOpened(message, messageId, shown, {
		canManage: access.canManage,
		sendState: sendStates?.get(messageId),
		spoofedMatch,
		listHeaders,
	});
}
