import { desc, eq, inArray } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { queryInChunks } from "@/db/chunk-utils";
import { messages, outboundJobs } from "@/db/schema";
import { getRetentionCutoff, PRUNING_POLICY } from "@/lib/maintenance/pruning-utils";
import { FAILED_SEND_STATUS, PENDING_SEND_STATUS, STUCK_SENDING_AFTER_MS, type SendState } from "./send-state-utils";

/**
 * The outbound state of the queued and failed messages among `rows`, from their newest outbound job: whether
 * Cancel send can still win (the job is unclaimed), whether delivery is under way and whether it has stalled. A
 * failed message's error is only told to its author.
 */
export async function loadSendStates(
	db: AppDatabase,
	rows: readonly { id: string; status: string; userId: string; createdAt: Date }[],
	viewerId: string,
	now = Date.now(),
): Promise<Map<string, SendState>> {
	const open = rows.filter((row) => row.status === PENDING_SEND_STATUS || row.status === FAILED_SEND_STATUS);
	const states = new Map<string, SendState>();
	if (open.length === 0) return states;
	const jobs = await queryInChunks(
		open.map((row) => row.id),
		(ids) =>
			db
				.select({
					messageId: outboundJobs.messageId,
					status: outboundJobs.status,
					updatedAt: outboundJobs.updatedAt,
					scheduledAt: outboundJobs.scheduledAt,
					error: outboundJobs.error,
				})
				.from(outboundJobs)
				.where(inArray(outboundJobs.messageId, ids))
				.orderBy(desc(outboundJobs.createdAt)),
	);
	const newest = new Map<string, (typeof jobs)[number]>();
	for (const job of jobs) if (job.messageId && !newest.has(job.messageId)) newest.set(job.messageId, job);
	for (const row of open) states.set(row.id, describeSendState(row, newest.get(row.id), viewerId, now));
	return states;
}

/** A day before the cleanup removes finished jobs, so no clock or time of the run lets the two cross. */
const JOB_KEPT_MARGIN_DAYS = 1;

/**
 * What a queued message without a job is. `storing`: just written. `never-sent`: older, but young enough that a
 * finished job would still be there, so the send broke off before it had one. `unknown`: its job may have been cleaned
 * up after the mail went out.
 */
export function sendWithoutJob(createdAt: Date, now = Date.now()): "storing" | "never-sent" | "unknown" {
	if (now - createdAt.getTime() < STUCK_SENDING_AFTER_MS) return "storing";
	const kept = getRetentionCutoff(new Date(now), PRUNING_POLICY.outboundJobsDays - JOB_KEPT_MARGIN_DAYS);
	return kept && createdAt > kept ? "never-sent" : "unknown";
}

type OutboundJobRow = { status: string; updatedAt: Date | null; scheduledAt: Date | null; error: string | null };

function describeSendState(
	row: { status: string; userId: string; createdAt: Date },
	job: OutboundJobRow | undefined,
	viewerId: string,
	now: number,
): SendState {
	const queued = row.status === PENDING_SEND_STATUS;
	const own = row.userId === viewerId;
	const inFlight = queued && job?.status === "sending";
	const jobless = queued && !job ? sendWithoutJob(row.createdAt, now) : null;
	const since = inFlight ? job.updatedAt : jobless === "never-sent" ? row.createdAt : null;
	const sendingFor = since ? now - since.getTime() : 0;
	return {
		status: queued ? PENDING_SEND_STATUS : FAILED_SEND_STATUS,
		scheduledAt: job?.scheduledAt ? job.scheduledAt.toISOString() : null,
		cancellable: queued && job?.status === "queued",
		inFlight,
		...(sendingFor >= STUCK_SENDING_AFTER_MS ? { stuckMinutes: Math.floor(sendingFor / 60_000) } : {}),
		...(jobless === "unknown" ? { outcomeUnknown: true } : {}),
		own,
		...(!queued && own ? { error: job?.error ?? null } : {}),
	};
}

/** The list condition for a `status` filter naming one status or, for the Sent folder, several. */
export function statusFilterCondition(statuses: readonly string[]): SQL {
	return statuses.length === 1 ? eq(messages.status, statuses[0]) : inArray(messages.status, [...statuses]);
}
