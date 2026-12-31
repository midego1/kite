import { and, eq, or } from "drizzle-orm";
import { getDb } from "@/db";
import { messages, outboundJobs } from "@/db/schema";
import { giveBackJobClaim, isJobClaimed } from "@/lib/email/job-claim";
import { MAX_QUEUE_DELAY_SECONDS } from "@/lib/email/queue-wait-utils";
import { newId } from "@/lib/ids";
import { buildSnippet } from "@/lib/email/parse";
import { dispatchWebhooks } from "@/lib/email/webhooks";
import { isUserChosenSend, recordOutboundContacts } from "@/lib/email/outbound-contacts";
import { getAuthorizedSenderAddress } from "@/lib/email/sender";
import { assertWithinSendLimits } from "@/lib/email/send-limits";
import { getEmailAddressList, joinEmailAddressList, splitEmailAddressList } from "@/lib/email/address";
import { formatMessageIdHeader, normalizeMessageId, parseMessageIdList } from "@/lib/email/threading";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { loadMessageAttachmentContents, validateAttachments } from "@/lib/email/attachments";
import { dropNewSend, storeNewSend } from "@/lib/email/new-send";
import type { AttachmentContent } from "@/lib/email/attachment-types";
import { MissingAttachmentError } from "@/lib/email/missing-attachment";
import { getOutboundAttachmentMaxMb } from "@/lib/email/attachment-policy";
import { getOutboundProviderConfig, sendThroughProvider } from "@/lib/email/outbound-provider";
import { prepareCloudflareAttachments } from "@/lib/email/cloud-attachment-utils";
import { runPostDeliveryStep } from "@/lib/email/post-delivery-utils";
import { supersedeOlderReplies } from "@/lib/agent/auto-read/suggestion-lifecycle";
import { approveSentRecipients } from "@/lib/screener/release";
import { recordMetric } from "@/lib/metrics.mjs";
import { isNodeRuntime } from "@/lib/runtime";
import { ObjectRefusedError, StorageOutOfReachError } from "@/lib/storage/out-of-reach";
import { assertWithinProviderLimit } from "@/lib/external-accounts/submit-utils";
import { recordConnectedSend, requeueAfterRefusal, submissionFor } from "@/lib/email/send-connected";
import { triggerEmbeddingDrain } from "@/lib/semantic/indexer";
import { asItLeaves } from "@/lib/email/text-only-mark-utils";
import { rekeyConversationNotes } from "@/lib/notes/service";
import { assertNotSuppressed } from "@/lib/email/suppression";
import { noteFailedDelivery } from "@/lib/email/send-outcome";
import { SuppressedRecipientError, suppressedAtDeliveryMessage } from "@/lib/email/suppression-utils";

export type SendEmailInput = {
	userId: string;
	from: string;
	/** One header-style list or an array; each entry may carry a display name. */
	to: string | string[];
	cc?: string | string[];
	bcc?: string | string[];
	subject: string;
	html?: string;
	text?: string;
	headers?: Record<string, string>;
	/** Message-ID of the message being replied to, with or without angle brackets. */
	inReplyTo?: string | null;
	/** References chain, as a header string or a list of Message-IDs. */
	references?: string | string[] | null;
	/** Conversation to file the sent copy under; defaults to its own Message-ID. */
	threadId?: string | null;
	mailboxId: string;
	attachments?: AttachmentContent[];
	/** Future delivery time. Values at or before the current time send immediately. */
	scheduledAt?: string | Date;
	publicOrigin?: string;
	/** Caller-chosen id for the stored message, so a retried caller can find the row it already wrote. */
	messageId?: string;
	/** Lets From be the user's connected account (spec §7.3): the signed-in composer only, never keys or automations. */
	connectedAccounts?: boolean;
	/**
	 * False for mail a program sends on the user's behalf (module mail such as RSVPs): its recipients are not saved
	 * as contacts. Auto-replies (an `Auto-Submitted` header) never are either.
	 */
	recordContacts?: boolean;
	/**
	 * Listed addresses (`src/lib/email/suppression.ts`) the user confirmed sending to after a refusal named them. Any
	 * other listed recipient refuses the send, when it is accepted and again when it is delivered.
	 */
	confirmedSuppressed?: string[];
};

/** What an outbound job stores: the send as it was authorized, with the connected account it goes through. */
type OutboundJobPayload = SendEmailInput & { externalAccountId?: string | null };

const MAX_RECIPIENTS = 50;

export type PreparedDelivery = {
	input: SendEmailInput;
	messageId: string;
	jobId: string;
	from: string;
	mailboxId: string;
	to: string[];
	cc: string[];
	bcc: string[];
	headers: Record<string, string>;
	attachments: AttachmentContent[];
	/** The connected account the message goes out through, or null for the From domain's provider. */
	externalAccountId: string | null;
	/** Which try this is; only a send through an account is tried again (after a 4xx). */
	attempt: number;
	/** Read back from a queued job (scheduled, held for Undo, or retried): the list is checked again before delivery. */
	queued?: true;
	/** Its time, when Send now took it ahead of its queue message (`giveBackJobClaim`). */
	requeueFor?: Date;
	/** Set once it is handed to the provider: from then on a failure may leave open whether it went out. */
	handedOver?: true;
};

function toRecipientList(value: string | string[] | undefined): string[] {
	const entries = Array.isArray(value) ? value : splitEmailAddressList(value);
	const seen = new Set<string>();
	const result: string[] = [];
	for (const entry of entries) {
		const [address] = getEmailAddressList(entry);
		if (!address || seen.has(address)) continue;
		seen.add(address);
		result.push(entry.trim());
	}
	return result;
}

function chooseMessageId(input: SendEmailInput): string {
	return input.messageId ?? newId("msg");
}

export async function sendEmail(
	env: CloudflareEnv,
	input: SendEmailInput,
): Promise<{ messageId: string; scheduled?: boolean; retrying?: boolean }> {
	const db = getDb(env);
	const sender = await getAuthorizedSenderAddress(env, input);
	await assertWithinSendLimits(env, input.userId);
	const attachments = input.attachments ?? [];
	validateAttachments(attachments);
	const maxAttachmentMb = await getOutboundAttachmentMaxMb(env);
	const maxAttachmentBytes = maxAttachmentMb * 1_000_000;
	if (
		attachments.some((attachment) => attachment.content.byteLength > maxAttachmentBytes) ||
		attachments.reduce((total, attachment) => total + attachment.content.byteLength, 0) > maxAttachmentBytes
	) {
		throw new Error(`Attachments exceed the administrator's ${maxAttachmentMb} MB outgoing limit`);
	}
	if (input.subject.length > 998) throw new Error("Subject exceeds Cloudflare's 998-character limit");
	// A provider's own limit counts the encoded message, so a send through an account is refused before it is queued.
	assertWithinProviderLimit(sender.sendLimit, input, attachments);

	const to = toRecipientList(input.to);
	const cc = toRecipientList(input.cc);
	const bcc = toRecipientList(input.bcc);
	if (to.length === 0) throw new Error("At least one recipient is required");
	if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) {
		throw new Error(`A message can have at most ${MAX_RECIPIENTS} recipients`);
	}
	// An address that bounced or complained is refused before anything is stored, unless the user confirmed it.
	await assertNotSuppressed(env, input.userId, [...to, ...cc, ...bcc], input.confirmedSuppressed);
	const inReplyTo = normalizeMessageId(input.inReplyTo);
	const references = Array.isArray(input.references)
		? input.references.map((id) => normalizeMessageId(id)).filter((id): id is string => !!id)
		: parseMessageIdList(input.references);
	const headers: Record<string, string> = { ...input.headers };
	if (inReplyTo) headers["In-Reply-To"] = `<${inReplyTo}>`;
	if (references.length > 0) headers.References = formatMessageIdHeader(references);
	if (
		new TextEncoder().encode(
			Object.entries(headers)
				.map(([name, value]) => `${name}: ${value}\r\n`)
				.join(""),
		).byteLength >
		16 * 1024
	) {
		throw new Error("Headers exceed Cloudflare's 16 KB limit");
	}

	const messageId = chooseMessageId(input);
	const requestedSchedule = input.scheduledAt ? new Date(input.scheduledAt) : null;
	const scheduledAt = requestedSchedule && requestedSchedule.getTime() > Date.now() ? requestedSchedule : null;
	const snippet = buildSnippet(input.text ?? null, input.html ?? null);
	const toAddr = joinEmailAddressList(to);

	const jobId = newId("job");
	const insert = db.insert(messages).values({
		id: messageId,
		userId: input.userId,
		mailboxId: sender.mailboxId,
		direction: "outbound",
		fromAddr: sender.fromAddr,
		toAddr,
		ccAddr: cc.length ? joinEmailAddressList(cc) : null,
		bccAddr: bcc.length ? joinEmailAddressList(bcc) : null,
		subject: input.subject,
		snippet,
		textBody: input.text ?? null,
		htmlBody: input.html ?? null,
		status: "queued",
		read: true,
		threadId: input.threadId ?? null,
		inReplyTo,
		references: references.length ? references.join(" ") : null,
	});
	const jobRow = () =>
		db.insert(outboundJobs).values({
			id: jobId,
			userId: input.userId,
			messageId,
			// An immediate send is claimed up front so cancelQueuedSend can never undo it mid-delivery.
			status: scheduledAt ? "queued" : "sending",
			payload: JSON.stringify({
				...input,
				from: sender.fromAddr,
				to,
				cc,
				bcc,
				mailboxId: sender.mailboxId,
				externalAccountId: sender.externalAccountId,
				attachments: attachments.map(({ content: _content, ...attachment }) => attachment),
			}),
			scheduledAt,
		});
	await storeNewSend(env, { messageId, jobId, userId: input.userId, scheduledAt, insert, jobRow, attachments });

	const delivery: PreparedDelivery = {
		input: { ...input, attachments: undefined },
		messageId,
		jobId,
		from: sender.fromAddr,
		mailboxId: sender.mailboxId,
		to,
		cc,
		bcc,
		headers,
		attachments,
		externalAccountId: sender.externalAccountId,
		attempt: 1,
	};
	if (scheduledAt) {
		try {
			await enqueueScheduledDelivery(env, delivery, scheduledAt);
		} catch (error) {
			// The queue may have taken it all the same.
			noteFailedDelivery(error);
			if ((await dropNewSend(env, messageId, jobId)) === "dropped") throw error;
		}
		return { messageId, scheduled: true };
	}

	return { messageId, ...(await deliverOrThrow(env, delivery)) };
}

/** An immediate send whose claim was taken back before the provider call was not delivered: say so. */
async function deliverOrThrow(env: CloudflareEnv, delivery: PreparedDelivery): Promise<{ retrying?: true }> {
	const outcome = await deliverEmail(env, delivery).catch((error: unknown) => {
		if (delivery.handedOver) noteFailedDelivery(error);
		throw error;
	});
	if (outcome === "taken_back") throw new Error("The send was taken back before it was delivered");
	return outcome === "retrying" ? { retrying: true } : {};
}

/**
 * Records a claimed send that did not go out. Only the worker that still holds the send may mark it failed: after a
 * stuck recovery or a cancel the message is a draft again and a late failure must not touch it. Both rows change or
 * neither: a failed message whose job still says `sending` could not be taken back to Drafts.
 */
async function markSendFailed(env: CloudflareEnv, delivery: PreparedDelivery, error: string): Promise<void> {
	const { input, messageId, jobId } = delivery;
	const db = getDb(env);
	const [[failedMessage]] = await db.batch([
		db
			.update(messages)
			.set({ status: "failed" })
			.where(and(eq(messages.id, messageId), eq(messages.status, "queued")))
			.returning({ id: messages.id }),
		db
			.update(outboundJobs)
			.set({ status: "failed", error, updatedAt: new Date() })
			.where(and(eq(outboundJobs.id, jobId), eq(outboundJobs.status, "sending"))),
	]);
	if (failedMessage)
		await runPostDeliveryStep(`message.failed webhook for ${messageId}`, () =>
			dispatchWebhooks(env, input.userId, "message.failed", { messageId, error }),
		);
}

/**
 * Delivers a claimed send. Resolves to `taken_back` when the send was taken back before the provider call, so
 * nothing was delivered; `sent` once the provider accepted it, even if it had been taken back by then; `retrying`
 * when a connected account's server asked to try later and the job was queued again.
 */
async function deliverEmail(
	env: CloudflareEnv,
	delivery: PreparedDelivery,
): Promise<"sent" | "taken_back" | "retrying"> {
	const { input, messageId, jobId, from, mailboxId, to, cc, bcc, headers, attachments } = delivery;
	const db = getDb(env);
	const toAddr = joinEmailAddressList(to);
	let response: Awaited<ReturnType<typeof sendThroughProvider>>;
	let providerName = "";
	let leaving = asItLeaves({});
	const started = Date.now();
	const record = (outcome: "sent" | "failed") =>
		recordMetric(env.METRICS, {
			event: "send",
			service: isNodeRuntime(env) ? "node" : "kite",
			name: providerName,
			outcome,
			durationMs: Date.now() - started,
			attempts: to.length + cc.length + bcc.length,
			version: env.CF_VERSION_METADATA?.id ?? "",
		});
	try {
		const provider = await getOutboundProviderConfig(env, from, submissionFor(delivery, input.userId));
		providerName = provider.provider;
		// Cloudflare's 5 MiB cap forces big files into download links; Resend takes
		// the attachments directly (the admin's outgoing limit still applies).
		const prepared =
			provider.provider === "cloudflare"
				? await prepareCloudflareAttachments(env, attachments, {
						subject: input.subject,
						html: input.html,
						text: input.text,
						headers,
						publicOrigin: input.publicOrigin,
					})
				: { attachments, html: input.html, sentHtml: input.html, text: input.text };
		leaving = asItLeaves(prepared);
		if (prepared.text !== input.text || prepared.html !== input.html) {
			await db
				.update(messages)
				.set({ textBody: prepared.text ?? null, htmlBody: prepared.html ?? null })
				.where(and(eq(messages.id, messageId), eq(messages.status, "queued")));
		}
		// A send that waited (scheduled, held for Undo) is refused when an address bounced or complained meanwhile.
		if (delivery.queued) await assertStillDeliverable(env, input, [...to, ...cc, ...bcc]);
		// Just before the provider call: a send taken back (moved to Drafts after it stalled) is not delivered.
		if (!(await isJobClaimed(db, jobId))) {
			console.warn(`Outbound job ${jobId} for ${messageId} is no longer claimed; not delivering`);
			return "taken_back";
		}
		delivery.handedOver = true;
		response = await sendThroughProvider(
			env,
			provider,
			{
				from,
				to,
				cc,
				bcc,
				subject: input.subject,
				headers,
				html: leaving.sentHtml,
				text: prepared.text,
				attachments: prepared.attachments.map((attachment) => ({
					filename: attachment.filename,
					type: attachment.type,
					content: attachment.content,
					disposition: attachment.disposition === "inline" && attachment.contentId ? "inline" : "attachment",
					contentId: attachment.contentId,
				})),
			},
			jobId,
		);
	} catch (err) {
		record("failed");
		const error = err instanceof Error ? err.message : "Send failed";
		// Only thrown before the provider is reached: a send that waited goes on waiting for the storage.
		if (delivery.queued && err instanceof StorageOutOfReachError && (await giveBackJobClaim(env, delivery))) throw err;
		// Only a 4xx from a connected account's server is tried again; anything that may have been delivered never is.
		if (await requeueAfterRefusal(env, delivery, err)) return "retrying";
		await markSendFailed(env, delivery, error);
		throw err;
	}

	record("sent");
	// The provider has accepted the message from here on. Nothing below may mark it
	// failed or rethrow, or a retry would deliver it a second time.
	let markedSent = false;
	const threadId = input.threadId ?? normalizeMessageId(response.messageId) ?? messageId;
	const writeSentStatus = async () => {
		// A fresh message starts its own conversation; Cloudflare's Message-ID is what
		// any reply will name in In-Reply-To, so key the thread by it. Only a message still queued becomes
		// sent: one moved back to Drafts after a stuck recovery stays the draft it is.
		const updated = await db
			.update(messages)
			.set({
				status: "sent",
				providerMessageId: response.messageId,
				threadId,
				...leaving.row,
				// A send through a connected account keeps the exact bytes that went out (spec §7.3).
				...(response.rawR2Key ? { rawR2Key: response.rawR2Key } : {}),
			})
			.where(
				and(
					eq(messages.id, messageId),
					// Already written when the answer to the first try was lost.
					or(
						eq(messages.status, "queued"),
						and(eq(messages.status, "sent"), eq(messages.providerMessageId, response.messageId)),
					),
				),
			)
			.returning({ id: messages.id });
		markedSent = updated.length > 0;
	};
	// Tried twice: a mail that went out must not stay on "Sending…" because one write failed.
	const statusStep = () => runPostDeliveryStep(`sent status for ${messageId}`, writeSentStatus);
	const statusWritten = (await statusStep()) || (await statusStep());
	// Late only when the write ran and matched nothing; a write that failed (a transient database error) says
	// nothing about the message, so the normal steps below still run.
	if (statusWritten && !markedSent) {
		// The mail went out, but the send had been taken back: keep a trace and leave the draft alone.
		console.warn(`Outbound job ${jobId} for ${messageId} was delivered after it was taken back`);
		await runPostDeliveryStep(`audit log for late delivery of ${messageId}`, () =>
			createAuditLog(env, {
				actorUserId: input.userId,
				mailboxId,
				messageId,
				action: "email.send",
				metadata: { to: toAddr, subject: input.subject, lateAfterRecovery: true },
			}),
		);
		return "sent";
	}
	await recordConnectedSend(env, delivery, response);
	// Notes written while the message was its own conversation follow it onto the thread key the send just set; only
	// once that write landed, or they would sit under a key the message never got.
	if (markedSent)
		await runPostDeliveryStep(`conversation notes for ${messageId}`, () =>
			rekeyConversationNotes(db, mailboxId, messageId, threadId),
		);
	// Search by meaning: the status trigger already queued the message, so it is searchable before the next cron tick.
	await runPostDeliveryStep(`search embedding drain for ${messageId}`, () => triggerEmbeddingDrain(env));
	await runPostDeliveryStep(`agent reply suggestions for ${messageId}`, () => supersedeOlderReplies(env, messageId));
	await runPostDeliveryStep(`outbound contacts for ${messageId}`, () =>
		recordOutboundContacts(env, input, [...to, ...cc, ...bcc]),
	);
	// Like contacts: module mail and auto-replies go to people the user did not choose, so they pass no Screener.
	await runPostDeliveryStep(`screener approvals for ${messageId}`, async () => {
		if (isUserChosenSend(input)) await approveSentRecipients(env, mailboxId, input.userId, [...to, ...cc, ...bcc]);
	});
	await runPostDeliveryStep(`sent job status for ${jobId}`, () =>
		db
			.update(outboundJobs)
			.set({ status: "sent", updatedAt: new Date() })
			.where(and(eq(outboundJobs.id, jobId), eq(outboundJobs.status, "sending"))),
	);
	await runPostDeliveryStep(`message.outbound webhook for ${messageId}`, () =>
		dispatchWebhooks(env, input.userId, "message.outbound", {
			messageId,
			providerMessageId: response.messageId,
			to: toAddr,
			cc: cc.length ? joinEmailAddressList(cc) : undefined,
		}),
	);
	await runPostDeliveryStep(`audit log for ${messageId}`, () =>
		createAuditLog(env, {
			actorUserId: input.userId,
			mailboxId,
			messageId,
			action: "email.send",
			metadata: {
				to: toAddr,
				cc: cc.length ? joinEmailAddressList(cc) : undefined,
				subject: input.subject,
				...(delivery.externalAccountId ? { externalAccountId: delivery.externalAccountId } : {}),
			},
		}),
	);
	return "sent";
}

export type OutboundQueueMessage = {
	kind: "email.scheduled";
	jobId: string;
	messageId: string;
	scheduledAt: string;
	/** The try a send through a connected account is on; 1 when absent. */
	attempt?: number;
};

async function enqueueScheduledDelivery(
	env: CloudflareEnv,
	delivery: PreparedDelivery,
	scheduledAt: Date,
): Promise<void> {
	const delaySeconds = Math.min(
		MAX_QUEUE_DELAY_SECONDS,
		Math.max(1, Math.ceil((scheduledAt.getTime() - Date.now()) / 1000)),
	);
	await env.OUTBOUND_QUEUE.send(
		{
			kind: "email.scheduled",
			jobId: delivery.jobId,
			messageId: delivery.messageId,
			scheduledAt: scheduledAt.toISOString(),
			...(delivery.attempt > 1 ? { attempt: delivery.attempt } : {}),
		},
		{ delaySeconds },
	);
}

/**
 * A job waiting for its retry after a refusal (queued, with that refusal as its error) belongs to the retry's queue
 * message, which carries the try it is on (2 or more). A message without one is an earlier try's (the undo window's,
 * left over after Send now) that the retry already took over, and must not claim the job again at attempt 1.
 * Judging by the attempt, not the time, keeps retries that were already queued before this check existed.
 */
function isStaleQueueMessage(job: { error: string | null }, attempt: number | undefined): boolean {
	return !!job.error && (attempt ?? 1) < 2;
}

export async function processOutboundQueue(env: CloudflareEnv, payload: OutboundQueueMessage): Promise<void> {
	const db = getDb(env);
	const [job] = await db
		.select({
			status: outboundJobs.status,
			payload: outboundJobs.payload,
			error: outboundJobs.error,
		})
		.from(outboundJobs)
		.where(eq(outboundJobs.id, payload.jobId))
		.limit(1);
	if (!job || job.status !== "queued") return;
	const scheduledAt = new Date(payload.scheduledAt);
	if (isStaleQueueMessage(job, payload.attempt)) return;
	const delivery = preparedDeliveryFromJob(job.payload, payload.jobId, payload.messageId, payload.attempt);
	if (scheduledAt.getTime() > Date.now()) {
		await enqueueScheduledDelivery(env, delivery, scheduledAt);
		return;
	}
	await claimAndDeliver(env, delivery);
}

export function preparedDeliveryFromJob(
	jobPayload: string,
	jobId: string,
	messageId: string,
	attempt: number | undefined,
): PreparedDelivery {
	const input = JSON.parse(jobPayload) as OutboundJobPayload;
	const to = toRecipientList(input.to);
	const cc = toRecipientList(input.cc);
	const bcc = toRecipientList(input.bcc);
	const inReplyTo = normalizeMessageId(input.inReplyTo);
	const references = Array.isArray(input.references)
		? input.references.map((id) => normalizeMessageId(id)).filter((id): id is string => !!id)
		: parseMessageIdList(input.references);
	const headers: Record<string, string> = { ...input.headers };
	if (inReplyTo) headers["In-Reply-To"] = `<${inReplyTo}>`;
	if (references.length > 0) headers.References = formatMessageIdHeader(references);
	return {
		input,
		messageId,
		jobId,
		from: input.from,
		mailboxId: input.mailboxId,
		to,
		cc,
		bcc,
		headers,
		attachments: [],
		externalAccountId: input.externalAccountId ?? null,
		attempt: Math.max(1, Math.floor(Number(attempt) || 1)),
		queued: true,
	};
}

/** The list check at delivery: the refusal says why the message was not sent and what to do. */
async function assertStillDeliverable(env: CloudflareEnv, input: SendEmailInput, recipients: string[]) {
	try {
		await assertNotSuppressed(env, input.userId, recipients, input.confirmedSuppressed);
	} catch (error) {
		if (error instanceof SuppressedRecipientError) throw new Error(suppressedAtDeliveryMessage(error.addresses));
		throw error;
	}
}

/**
 * Claiming the job is the single gate shared with cancelQueuedSend and sendQueuedNow: whichever
 * conditional update wins decides whether the message goes out, is undone, or is sent early. A file that is no longer
 * in storage, or that the storage says it will not hand over (`ObjectRefusedError`), fails the send, so its author reads why and can take the message back
 * to Drafts; any other error while reading leaves the job queued for a later try (`runOutboundQueueMessage`).
 */
export async function claimAndDeliver(
	env: CloudflareEnv,
	delivery: PreparedDelivery,
): Promise<"sent" | "taken_back" | "retrying" | "not_claimed"> {
	const db = getDb(env);
	let unreadable: Error | null = null;
	try {
		delivery.attachments = await loadMessageAttachmentContents(env, delivery.messageId);
	} catch (error) {
		if (!(error instanceof MissingAttachmentError || error instanceof ObjectRefusedError)) throw error;
		unreadable = error;
	}
	const [claimed] = await db
		.update(outboundJobs)
		.set({ status: "sending", updatedAt: new Date() })
		.where(and(eq(outboundJobs.id, delivery.jobId), eq(outboundJobs.status, "queued")))
		.returning({ id: outboundJobs.id });
	if (!claimed) return "not_claimed";
	if (unreadable) {
		await markSendFailed(env, delivery, unreadable.message);
		throw unreadable;
	}
	return deliverEmail(env, delivery);
}
