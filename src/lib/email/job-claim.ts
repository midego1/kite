import { and, eq } from "drizzle-orm";
import { getDb, type AppDatabase } from "@/db";
import { outboundJobs } from "@/db/schema";
import { MAX_QUEUE_DELAY_SECONDS } from "@/lib/email/queue-wait-utils";

/** Whether the job is still claimed (`sending`), that is, nothing took the send back since it was claimed. */
export async function isJobClaimed(db: AppDatabase, jobId: string): Promise<boolean> {
	const [job] = await db
		.select({ status: outboundJobs.status })
		.from(outboundJobs)
		.where(eq(outboundJobs.id, jobId))
		.limit(1);
	return job?.status === "sending";
}

/** Longer than giving a claim back takes: a queue message that finds the job still claimed does nothing. */
const RELEASE_MARGIN_SECONDS = 5 * 60;

/** A claimed send that is given back. `requeueFor` is its time when no queue message of its own holds the claim. */
type GivenBack = { jobId: string; messageId: string; requeueFor?: Date };

/**
 * Gives a claim back: the send waits in the queue again. Only for a delivery that has not reached the provider. The
 * queue tries its own message again, but a send claimed ahead of it (Send now) gets a new one first: the old one may
 * have come and gone while the job was claimed, and one too many does nothing. False when nothing would send it any
 * more (that message was refused) or it was taken back meanwhile.
 */
export async function giveBackJobClaim(env: CloudflareEnv, { jobId, messageId, requeueFor }: GivenBack) {
	if (requeueFor) {
		const untilDue = Math.ceil((requeueFor.getTime() - Date.now()) / 1000);
		const delaySeconds = Math.min(MAX_QUEUE_DELAY_SECONDS, Math.max(RELEASE_MARGIN_SECONDS, untilDue));
		try {
			await env.OUTBOUND_QUEUE.send(
				{ kind: "email.scheduled", jobId, messageId, scheduledAt: requeueFor.toISOString() },
				{ delaySeconds },
			);
		} catch (error) {
			console.warn(`Could not queue ${messageId} again`, error);
			return false;
		}
	}
	return releaseJobClaim(getDb(env), jobId);
}

async function releaseJobClaim(db: AppDatabase, jobId: string): Promise<boolean> {
	const released = await db
		.update(outboundJobs)
		.set({ status: "queued", updatedAt: new Date() })
		.where(and(eq(outboundJobs.id, jobId), eq(outboundJobs.status, "sending")))
		.returning({ id: outboundJobs.id });
	return released.length > 0;
}

/**
 * Renews a claimed job's `updatedAt` while its delivery is still under way, so a slow provider never makes the send
 * look stalled (`STUCK_SENDING_AFTER_MS`) and taken back while it may still be delivered. False when the job is no
 * longer claimed: it was taken back, and nothing more may be sent.
 */
export async function renewJobClaim(db: AppDatabase, jobId: string): Promise<boolean> {
	const renewed = await db
		.update(outboundJobs)
		.set({ updatedAt: new Date() })
		.where(and(eq(outboundJobs.id, jobId), eq(outboundJobs.status, "sending")))
		.returning({ id: outboundJobs.id });
	return renewed.length > 0;
}
