import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { inJsonArray } from "@/db/chunk-utils";
import { messages, outboundJobs } from "@/db/schema";
import { emailSuppressions } from "@/db/schema/email-suppressions";
import { getEmailAddressList } from "@/lib/email/address";
import { senderDmarc } from "@/lib/email/thread-join-utils";
import { newId } from "@/lib/ids";
import { isNoSuchTableError } from "@/lib/modules/state-utils";
import {
	readReturnedReport,
	refusedRecipients,
	REPORT_WINDOW_MS,
	SuppressedRecipientError,
	suppressionAddress,
	type ReportPart,
	type SuppressionReason,
	suppressedAtDeliveryMessage,
} from "./suppression-utils";

/**
 * The per-user bounce and complaint list (migration 0116, ported from upstream Mailflare #376; rules in
 * `suppression-utils.ts`). Filled from returned mail only, read by every send at the time it is accepted and again
 * at delivery. Before the migration the list reads as empty and returned mail is not recorded.
 */

export class SuppressionsUnavailableError extends Error {
	constructor() {
		super("Apply the pending database update first");
		this.name = "SuppressionsUnavailableError";
	}
}

/** The listed addresses among `addresses` (bare, lower case), or none before the migration. */
export async function listedAddresses(
	env: CloudflareEnv,
	userId: string,
	addresses: readonly string[],
): Promise<Set<string>> {
	const wanted = [...new Set(addresses.map(suppressionAddress).filter((value): value is string => !!value))];
	if (!wanted.length) return new Set();
	try {
		const rows = await getDb(env)
			.select({ address: emailSuppressions.address })
			.from(emailSuppressions)
			.where(and(eq(emailSuppressions.userId, userId), inJsonArray(emailSuppressions.address, wanted)));
		return new Set(rows.map((row) => row.address));
	} catch (error) {
		if (isNoSuchTableError(error)) return new Set();
		throw error;
	}
}

/**
 * Refuses a send to a listed address the user did not confirm (`confirmed`: the addresses a refusal named, sent
 * back by the composer once the user agreed). Called when a send is accepted and again just before delivery, so a
 * scheduled or held send to an address that bounced meanwhile is refused too.
 */
export async function assertNotSuppressed(
	env: CloudflareEnv,
	userId: string,
	recipients: readonly string[],
	confirmed: readonly string[] = [],
): Promise<void> {
	const refused = refusedRecipients(recipients, await listedAddresses(env, userId, recipients), confirmed);
	if (refused.length) throw new SuppressedRecipientError(refused);
}

/** The list check at delivery: the refusal says why the message was not sent and what to do. */
export async function assertStillDeliverable(
	env: CloudflareEnv,
	input: { userId: string; confirmedSuppressed?: string[] },
	recipients: string[],
): Promise<void> {
	try {
		await assertNotSuppressed(env, input.userId, recipients, input.confirmedSuppressed);
	} catch (error) {
		if (error instanceof SuppressedRecipientError) throw new Error(suppressedAtDeliveryMessage(error.addresses));
		throw error;
	}
}

export type SuppressionEntry = {
	id: string;
	address: string;
	reason: SuppressionReason;
	detail: string | null;
	reportCount: number;
	createdAt: string;
	updatedAt: string;
};

/** The user's whole list, newest first; `migrationPending` before 0116. */
export async function listSuppressions(
	env: CloudflareEnv,
	userId: string,
): Promise<{ suppressions: SuppressionEntry[]; migrationPending?: true }> {
	try {
		const rows = await getDb(env)
			.select()
			.from(emailSuppressions)
			.where(eq(emailSuppressions.userId, userId))
			.orderBy(desc(emailSuppressions.updatedAt));
		return {
			suppressions: rows.map((row) => ({
				id: row.id,
				address: row.address,
				reason: row.reason,
				detail: row.detail,
				reportCount: row.reportCount,
				createdAt: row.createdAt.toISOString(),
				updatedAt: row.updatedAt.toISOString(),
			})),
		};
	} catch (error) {
		if (isNoSuchTableError(error)) return { suppressions: [], migrationPending: true };
		throw error;
	}
}

/** Takes an address off the user's own list; the removed address, or null when the user has no such entry. */
export async function removeSuppression(env: CloudflareEnv, userId: string, id: string): Promise<string | null> {
	try {
		const [removed] = await getDb(env)
			.delete(emailSuppressions)
			.where(and(eq(emailSuppressions.id, id), eq(emailSuppressions.userId, userId)))
			.returning({ address: emailSuppressions.address });
		return removed?.address ?? null;
	} catch (error) {
		if (isNoSuchTableError(error)) throw new SuppressionsUnavailableError();
		throw error;
	}
}

type ReturnedMail = {
	/** The mailbox the report arrived in and the stored report's id. */
	mailboxId: string;
	reportMessageId: string | null;
	/**
	 * Where delivery placed the report and the spam filter's verdict, each on its own: a report judged spam is not
	 * counted, also when a rule filed it in Trash.
	 */
	status: string;
	spamVerdict?: string | null;
	/** The report's From address and the intake hop's trusted `Authentication-Results`. */
	fromAddr: string;
	authenticationResults: string | null;
	parts: readonly ReportPart[];
	now?: Date;
};

/**
 * The message a report returns: sent from this mailbox and delivered in the last 30 days. The window counts from
 * the send, so a message scheduled long before it went out also counts: its row is as old as the scheduling, and its
 * delivered outbound job says when it went.
 */
async function reportedOriginal(env: CloudflareEnv, mailboxId: string, messageId: string, now: Date) {
	const db = getDb(env);
	const since = new Date(now.getTime() - REPORT_WINDOW_MS);
	const [original] = await db
		.select({
			id: messages.id,
			userId: messages.userId,
			to: messages.toAddr,
			cc: messages.ccAddr,
			bcc: messages.bccAddr,
			createdAt: messages.createdAt,
		})
		.from(messages)
		.where(
			and(
				eq(messages.mailboxId, mailboxId),
				inArray(messages.providerMessageId, [messageId, `<${messageId}>`]),
				eq(messages.direction, "outbound"),
			),
		)
		.orderBy(desc(messages.createdAt))
		.limit(1);
	if (!original) return null;
	if (original.createdAt >= since) return original;
	const [delivered] = await db
		.select({ id: outboundJobs.id })
		.from(outboundJobs)
		.where(
			and(eq(outboundJobs.messageId, original.id), eq(outboundJobs.status, "sent"), gte(outboundJobs.updatedAt, since)),
		)
		.limit(1);
	return delivered ? original : null;
}

/**
 * Records the hard bounces and complaints of a returned message. Only a report about a message sent from the same
 * mailbox in the last 30 days counts, only for addresses that message was sent to, and each lands on the list of the
 * user who sent it. A report judged spam, or whose From fails DMARC, counts for nothing. Returns what was recorded.
 */
async function recordReport(env: CloudflareEnv, mail: ReturnedMail): Promise<string[]> {
	if (mail.status === "spam" || mail.spamVerdict === "spam") return [];
	const report = readReturnedReport(mail.parts);
	if (!report?.originalMessageId || !report.addresses.length) return [];
	if (senderDmarc(mail.authenticationResults, mail.fromAddr) === "fail") return [];
	const now = mail.now ?? new Date();
	const db = getDb(env);
	const original = await reportedOriginal(env, mail.mailboxId, report.originalMessageId, now);
	if (!original?.userId) return [];
	const sentTo = new Set([original.to, original.cc, original.bcc].flatMap((list) => getEmailAddressList(list)));
	const recorded: string[] = [];
	for (const entry of report.addresses) {
		if (!sentTo.has(entry.address)) continue;
		// A complaint that names no recipient only counts for a message that went to one address: with Cc or Bcc the
		// visible To says nothing about who reported it.
		if (entry.inferred && sentTo.size !== 1) continue;
		try {
			await db
				.insert(emailSuppressions)
				.values({
					id: newId("sup"),
					userId: original.userId,
					address: entry.address,
					reason: entry.reason,
					detail: entry.detail,
					reportMessageId: mail.reportMessageId,
					createdAt: now,
					updatedAt: now,
				})
				.onConflictDoUpdate({
					target: [emailSuppressions.userId, emailSuppressions.address],
					set: {
						// A complaint outweighs a bounce and is never turned back into one.
						reason: sql`case when ${emailSuppressions.reason} = 'complaint' then 'complaint' else excluded.reason end`,
						detail: sql`case when ${emailSuppressions.reason} = 'complaint' and excluded.reason = 'bounce' then ${emailSuppressions.detail} else excluded.detail end`,
						reportMessageId: mail.reportMessageId,
						reportCount: sql`${emailSuppressions.reportCount} + 1`,
						updatedAt: now,
					},
				});
		} catch (error) {
			if (isNoSuchTableError(error)) return recorded;
			throw error;
		}
		recorded.push(entry.address);
	}
	return recorded;
}

/**
 * Delivery's hook for a stored message that may be returned mail (see `recordReport`). Best effort: a failure is
 * logged and records nothing. Returns the addresses recorded.
 */
export async function recordReturnedMail(
	env: CloudflareEnv,
	mailboxId: string,
	intake: { authenticationResults?: string | null },
	parsed: { attachments: readonly ReportPart[] },
	row: { id: string | null; status: string; spamVerdict?: string | null; fromAddr: string; now?: Date },
): Promise<string[]> {
	if (!parsed.attachments.length) return [];
	const { id, ...rest } = row;
	const mail = { ...rest, mailboxId, reportMessageId: id, authenticationResults: intake.authenticationResults ?? null };
	return recordReport(env, { ...mail, parts: parsed.attachments }).catch((error) => {
		console.error(`Returned mail not recorded for ${id}`, error);
		return [];
	});
}
