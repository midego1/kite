import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { messages } from "@/db/schema";
import { newId } from "@/lib/ids";
import { acceptAssistantRequest } from "@/lib/agent/email/intake";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { takenInAt } from "@/lib/domains/switched-off-utils";
import { RECEIVE_GIVEN_UP_ACTION } from "@/lib/email/inbound-queue-utils";
import { resolveInboundAddress } from "@/lib/email/routing";
import { getMessageContactNames } from "@/lib/contacts/service";
import { findSpoofedSenderContact } from "@/lib/contacts/spoofed-sender";
import { SPOOFED_SENDER_LOOKUP_TIMEOUT_MS, settleWithin } from "@/lib/contacts/spoofed-sender-utils";
import { getEmailAddress } from "@/lib/email/address";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { listMessageAttachments } from "@/lib/email/attachments";
import { loadBodiesForReader } from "@/lib/email/bodies";
import { deliverInboundMessage, recoverAgentWork, storedFromRaw } from "@/lib/email/inbound-deliver";
import { processExternalInbound } from "@/lib/email/inbound-external";
import { getMailingListHeadersFromRawR2Key, getUnsubscribeUrlFromRawR2Key } from "@/lib/email/unsubscribe";
import { readerMailingList } from "@/lib/email/mailing-list-utils";
import type { SessionUser } from "@/lib/auth/types";
import { isHiddenDraft } from "@/lib/messages/draft-privacy-utils";
import { loadSendStates } from "@/lib/messages/send-state";
import { loadMessageVia } from "@/lib/external-accounts/via";
import { triggerEmbeddingDrain } from "@/lib/semantic/indexer";
import { withDeliveredTo } from "@/lib/email/delivered-to-utils";
import { receivedRawMetadata } from "@/lib/email/redelivery";
import { assertWholeSince } from "@/lib/backups/restore-job-store";
import { foundOrGone } from "@/lib/storage/out-of-reach";

/** Mail a connected account's sync fetched (spec §6.4), with the flags it had at the source. */
export type InboundQueueSource = { kind: "external"; accountId: string; read: boolean; starred: boolean };

export type InboundQueueMessage = {
	from: string;
	to: string;
	rawR2Key: string;
	headers?: Record<string, string>;
	/**
	 * The `Authentication-Results` header the intake hop verified the message with, chosen at
	 * intake (`src/lib/spam/authentication-results-utils.ts`). Absent when no trusted hop checked
	 * the sender (the SMTP listener, an unsigned relay header map, Resend, SES): the copies in
	 * `headers` and the raw message are the sender's and never count.
	 */
	authenticationResults?: string | null;
	/** The SMTP listener saw a private client address: SPF was not checked (`intake-types.d.ts`). */
	privateClient?: boolean;
	/**
	 * Set only by a connected account's sync: the message goes into that account's mailbox instead of through domain
	 * routing, and the account's preset decides which Authentication-Results counts.
	 */
	source?: InboundQueueSource;
	/**
	 * When the first round of tries failed (epoch ms), set by `runInboundQueueMessage` on a message it queued again.
	 */
	waitingSince?: number;
	/**
	 * When it came in while the database was restored (epoch ms), set by `runInboundQueueMessage`, which keeps the message
	 * until that is over.
	 */
	heldSince?: number;
};

/**
 * One inbound queue message. `finalAttempt` tells it that it will not be tried again and `waiting` that a later round
 * follows, so a failure can be recorded where its owner sees it (a synced message's account).
 */
export async function processInboundMessage(
	env: CloudflareEnv,
	payload: InboundQueueMessage,
	options: { finalAttempt?: boolean; waiting?: boolean } = {},
): Promise<void> {
	if (payload.source?.kind === "external") {
		await processExternalInbound(env, payload, payload.source, options);
		return;
	}
	const db = getDb(env);
	const since = Date.now();
	// The sender is passed so that sender-based block rules resolve the same way here as they
	// do in the Worker email handler.
	const decision = await resolveInboundAddress(db, payload.to, payload.from, takenInAt(payload));

	// Nothing is stored on these three paths, so nothing would reference the raw object (Mailflare #219), unless an
	// earlier delivery of this queue message stored it before its mailbox changed. A thrown error never gets here:
	// the queue retries it and needs the object. So does one that is held because a restore ran meanwhile.
	const dropRaw = async () => {
		await assertWholeSince(env, since);
		const failed = (error: unknown) => console.error(`Raw cleanup failed for ${payload.rawR2Key}`, error);
		try {
			const [referenced] = await db
				.select({ id: messages.id })
				.from(messages)
				.where(eq(messages.rawR2Key, payload.rawR2Key))
				.limit(1);
			if (referenced) return;
		} catch (error) {
			return failed(error);
		}
		// Again, because that lookup may have met the empty table as well.
		await assertWholeSince(env, since);
		await env.BUCKET.delete(payload.rawR2Key).catch(failed);
	};

	if (!decision) {
		console.warn(`No routing for inbound address: ${payload.to}`);
		await dropRaw();
		return;
	}

	if (decision.action === "reject") {
		console.warn(`Rejected inbound: ${payload.to}`);
		await dropRaw();
		return;
	}

	// The assistant by email (docs/specs/assistant-by-email.md §4): never a mailbox message, so the usual delivery
	// path below does not apply. `acceptAssistantRequest` owns the raw object from here: it deletes it on every
	// "drop silently" guard failure, and keeps it on the accepted row until the queue consumer (or the stale-raw
	// sweep in `pruning.ts`) clears it.
	if (decision.action === "assistant") {
		await acceptAssistantRequest(env, payload, decision.assistantAddressId);
		return;
	}

	// Without a copy, a forward decision only reaches the queue when the forward itself failed: the Worker and intake
	// store the message then so it is never lost. It goes to the rule's mailbox when the rule names one; otherwise the
	// raw object is kept (the daily sweep removes it after a week) and the failure is logged with its key.
	if (decision.action === "forward" && !decision.keepCopy) {
		if (!decision.mailbox) {
			await assertWholeSince(env, since);
			console.error(
				`Forward ${payload.to} -> ${decision.forwardTo} failed and the rule has no mailbox; raw kept at ${payload.rawR2Key}`,
			);
			// Nothing forwards it any more: an administrator is told while the raw object is kept.
			const metadata = { to: payload.to, rawR2Key: payload.rawR2Key };
			await createAuditLog(env, { action: RECEIVE_GIVEN_UP_ACTION, metadata });
			return;
		}
		console.error(`Forward ${payload.to} -> ${decision.forwardTo} failed; delivering to the rule's mailbox`);
	}

	if (!decision.mailbox) {
		await dropRaw();
		return;
	}
	const target = { mailboxId: decision.mailbox.mailboxId, userId: decision.mailbox.userId };
	const stored = await storedFromRaw(env, target.mailboxId, payload.rawR2Key);
	if (stored) {
		await recoverAgentWork(env, target, stored, payload.headers);
		return;
	}

	// Out of reach throws, so the queue tries again instead of dropping the message.
	const raw = await foundOrGone(env, payload.rawR2Key, () => env.BUCKET.get(payload.rawR2Key));
	if (!raw) {
		console.error(`Missing R2 object: ${payload.rawR2Key}`);
		return;
	}

	await deliverInboundMessage(env, {
		target,
		from: payload.from,
		to: payload.to,
		rawR2Key: payload.rawR2Key,
		raw: await raw.arrayBuffer(),
		deliveredAddress: getEmailAddress(payload.to) || `${decision.mailbox.localPart}@${decision.mailbox.hostname}`,
		headers: payload.headers,
		authenticationResults: payload.authenticationResults ?? null,
		privateClient: payload.privateClient === true,
		heldSince: payload.heldSince,
	});
	// Search by meaning: the trigger already queued the message, so this only nudges it sooner; its failure must
	// never turn an accepted delivery into a retry.
	try {
		await triggerEmbeddingDrain(env);
	} catch (error) {
		console.error("Post-delivery step failed: search embedding drain", error);
	}
}

/** A fresh Mail store key for a received message, in the `inbound/<ms>-<id>.eml` form the raw sweeper relies on. */
export function newInboundRawKey(): string {
	return `inbound/${Date.now()}-${newId()}.eml`;
}

export async function storeRawToR2(
	env: CloudflareEnv,
	from: string,
	to: string,
	raw: ArrayBuffer,
	key = newInboundRawKey(),
): Promise<string> {
	const stored = withDeliveredTo(raw, to);
	await env.BUCKET.put(key, stored, {
		httpMetadata: { contentType: "message/rfc822" },
		customMetadata: await receivedRawMetadata(from, to, stored),
	});
	return key;
}

export async function getMessageWithBody(env: CloudflareEnv, userId: string, messageId: string) {
	const db = getDb(env);
	const [message] = await db.select().from(messages).where(eq(messages.id, messageId)).limit(1);
	if (!message || message.userId !== userId) return null;
	const contactNames = await getMessageContactNames(env, userId, message.fromAddr, message.toAddr);
	const attachments = await listMessageAttachments(env, messageId);
	const unsubscribeUrl = await getUnsubscribeUrlFromRawR2Key(env, message.rawR2Key);
	return { message: { ...message, ...contactNames }, body: message, attachments, unsubscribeUrl };
}

export async function getMessageWithBodyForUser(env: CloudflareEnv, user: SessionUser, messageId: string) {
	const db = getDb(env);
	const [row] = await db.select().from(messages).where(eq(messages.id, messageId)).limit(1);
	if (!row?.mailboxId || isHiddenDraft(row, user.id)) return null;
	const access = await getMailboxAccessLevel(db, user, row.mailboxId);
	if (!access?.canRead) return null;
	const [message] = await loadBodiesForReader(env, [row]);
	const [contactNames, attachments, listHeaders, sendStates, viaById, spoofedMatch] = await Promise.all([
		getMessageContactNames(env, message.userId, message.fromAddr, message.toAddr),
		listMessageAttachments(env, messageId),
		getMailingListHeadersFromRawR2Key(env, message.rawR2Key),
		loadSendStates(db, [message], user.id),
		loadMessageVia(env, [message]),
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
	const sendState = sendStates.get(message.id);
	const via = viaById.get(message.id);
	// The matched address is the mailbox owner's own contact: a delegate without full access
	// (who could not open Contacts and see it there either) learns only that a name matched one.
	const spoofedContact = spoofedMatch === null ? null : access.canManage ? spoofedMatch : true;
	return {
		message: {
			...message,
			...contactNames,
			...(sendState ? { sendState } : {}),
			...(via ? { via } : {}),
			spoofedContact,
		},
		body: message,
		attachments,
		unsubscribeUrl: listHeaders?.unsubscribeUrl ?? null,
		mailingList: readerMailingList(message, listHeaders, access.canManage),
	};
}

export async function getMessageMetadataForUser(env: CloudflareEnv, user: SessionUser, messageId: string) {
	const db = getDb(env);
	const [message] = await db
		.select({
			mailboxId: messages.mailboxId,
			rawR2Key: messages.rawR2Key,
			status: messages.status,
			userId: messages.userId,
			direction: messages.direction,
			spamSignals: messages.spamSignals,
		})
		.from(messages)
		.where(eq(messages.id, messageId))
		.limit(1);
	if (!message?.mailboxId || isHiddenDraft(message, user.id)) return null;
	const access = await getMailboxAccessLevel(db, user, message.mailboxId);
	if (!access?.canRead) return null;
	const [attachments, listHeaders] = await Promise.all([
		listMessageAttachments(env, messageId),
		getMailingListHeadersFromRawR2Key(env, message.rawR2Key),
	]);
	return {
		attachments,
		unsubscribeUrl: listHeaders?.unsubscribeUrl ?? null,
		mailingList: readerMailingList(message, listHeaders, access.canManage),
	};
}
