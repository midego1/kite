import { and, eq, exists, sql, type SQL } from "drizzle-orm";
import { getDb } from "@/db";
import { messages, outboundJobs } from "@/db/schema";
import { runPostDeliveryStep } from "@/lib/email/post-delivery-utils";
import { nextRoundDelaySeconds, SEND_WAIT_LIMIT_MS } from "@/lib/email/queue-wait-utils";
import { processOutboundQueue, type OutboundQueueMessage } from "@/lib/email/send";
import { dispatchWebhooks } from "@/lib/email/webhooks";
import { createLogger } from "@/lib/logger.mjs";

const log = createLogger("outbound");

/** Says only what is known: a restored backup can hold a waiting mail that went out after the backup was made. */
const OVERDUE_MESSAGE =
	"Kite had not sent it within 24 hours of its time. Check whether it arrived before you send it again.";
const NOT_QUEUED_MESSAGE = "Kite could not send it and could not plan another try. Edit it to send it again.";

const OVERDUE_BATCH = 50;

/** Whether the job still waits. When that cannot be read it may, and a queue message for a settled job does nothing. */
async function mayStillWait(env: CloudflareEnv, jobId: string): Promise<boolean> {
	try {
		const [job] = await getDb(env)
			.select({ status: outboundJobs.status })
			.from(outboundJobs)
			.where(eq(outboundJobs.id, jobId))
			.limit(1);
		return job?.status === "queued";
	} catch {
		return true;
	}
}

/**
 * The outbound queue's consumer for a waiting mail, on both runtimes. A failure that leaves the job `queued` (its files
 * cannot be read now) means nothing was sent, but the queue drops the message after four tries within about half a
 * minute. So the last of those queues it again for a later round (`nextRoundDelaySeconds`), as long as the job waits:
 * `failOverdueSends` ends that. Every try goes through the job's one claim, so a second queue message sends nothing.
 *
 * `final` says the queue will not try this delivery again.
 */
export async function runOutboundQueueMessage(
	env: CloudflareEnv,
	message: OutboundQueueMessage,
	{ final }: { final: boolean },
): Promise<void> {
	try {
		// Late already (a server that was off, or storage back just after the limit): it fails here too, never goes out.
		if (await failOverdueSends(env, new Date(), message.jobId)) return;
		await processOutboundQueue(env, message);
	} catch (error) {
		if (!final || !(await mayStillWait(env, message.jobId))) throw error;
		const delaySeconds = nextRoundDelaySeconds(Date.now() - Date.parse(message.scheduledAt));
		try {
			await env.OUTBOUND_QUEUE.send(message, { delaySeconds });
		} catch (refused) {
			// Nothing would send it any more, so its author hears it now and not after a day.
			await failWaitingSends(env, eq(outboundJobs.id, message.jobId), NOT_QUEUED_MESSAGE);
			throw refused;
		}
		log.warn("outbound.waiting", { messageId: message.messageId, delaySeconds, error });
	}
}

/**
 * Marks mail still waiting `SEND_WAIT_LIMIT_MS` past its time as failed, from the five-minute cron (or `jobId`
 * alone, when its queue message comes), so its author hears of it and can take it back to Drafts. It never sends: a job
 * whose queue message was lost long ago, or that a caller was told had failed, must not go out unexpectedly.
 */
export async function failOverdueSends(env: CloudflareEnv, now = new Date(), jobId?: string): Promise<number> {
	const dueBefore = Math.floor((now.getTime() - SEND_WAIT_LIMIT_MS) / 1000);
	const overdue = and(
		jobId ? eq(outboundJobs.id, jobId) : undefined,
		sql`coalesce(${outboundJobs.scheduledAt}, ${outboundJobs.createdAt}) <= ${dueBefore}`,
	);
	const failed = await failWaitingSends(env, overdue, OVERDUE_MESSAGE);
	if (failed) log.warn("outbound.overdue_failed", { count: failed });
	return failed;
}

/**
 * Fails the waiting sends `which` names. Only a job nobody claimed changes, together with its message, so a delivery
 * that claims it at the same moment wins or finds it settled.
 */
async function failWaitingSends(env: CloudflareEnv, which: SQL | undefined, reason: string): Promise<number> {
	const db = getDb(env);
	const jobs = await db
		.select({
			id: outboundJobs.id,
			userId: outboundJobs.userId,
			messageId: outboundJobs.messageId,
			error: outboundJobs.error,
		})
		.from(outboundJobs)
		.where(and(eq(outboundJobs.status, "queued"), which))
		.limit(OVERDUE_BATCH);
	let failed = 0;
	for (const { id, userId, messageId, error: refusal } of jobs) {
		// A connected account's server that asked to try later already said why.
		const error = refusal ?? reason;
		const waiting = and(eq(outboundJobs.id, id), eq(outboundJobs.status, "queued"));
		const [changed, settled] = await db.batch([
			db
				.update(messages)
				.set({ status: "failed" })
				.where(
					and(
						eq(messages.id, messageId ?? ""),
						eq(messages.status, "queued"),
						exists(db.select({ id: outboundJobs.id }).from(outboundJobs).where(waiting)),
					),
				)
				.returning({ id: messages.id }),
			db
				.update(outboundJobs)
				.set({ status: "failed", error, updatedAt: new Date() })
				.where(waiting)
				.returning({ id: outboundJobs.id }),
		]);
		failed += settled.length;
		if (messageId && changed.length)
			await runPostDeliveryStep(`message.failed webhook for ${messageId}`, () =>
				dispatchWebhooks(env, userId, "message.failed", { messageId, error }),
			);
	}
	return failed;
}
