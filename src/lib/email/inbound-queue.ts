import { databaseState } from "@/lib/backups/restore-job-store";
import type { DatabaseState } from "@/lib/backups/restore-job-types";
import { wasWholeSince } from "@/lib/backups/restore-job-utils";
import { RESTORE_POLL_SECONDS } from "@/lib/backups/utils";
import { leavePlace } from "@/lib/email/held-notices";
import { processInboundMessage, type InboundQueueMessage } from "@/lib/email/inbound";
import { RECEIVE_GIVEN_UP_ACTION } from "@/lib/email/inbound-queue-utils";
import {
	isProviderNotice,
	NOTICE_REFUSED_ACTION,
	NoticeRefusedError,
	type ProviderNotice,
} from "@/lib/email/provider-notice-utils";
import { processHeldNotice } from "@/lib/email/provider-notices";
import { nextRoundDelaySeconds, RECEIVE_WAIT_LIMIT_MS } from "@/lib/email/queue-wait-utils";
import { createLogger } from "@/lib/logger.mjs";
import { createAuditLog } from "@/lib/mailboxes/audit";

const log = createLogger("inbound");

/** What the inbound queue holds: a message in the Mail store, or a provider's notice of one still at the provider. */
type InboundWork = InboundQueueMessage | ProviderNotice;

/** Names it in the log and the audit row. */
const nameOf = (work: InboundWork) =>
	isProviderNotice(work) ? { provider: work.provider } : { rawR2Key: work.rawR2Key };

/**
 * Notes that a held notice was not accepted by the settings of the restored data, for Admin → Activity. It raises no
 * alert: nothing shows that there was a mail. Whether it was written down.
 */
async function recordRefused(env: CloudflareEnv, work: InboundWork, reason: string): Promise<boolean> {
	log.warn("inbound.notice_refused", { ...nameOf(work), reason });
	try {
		await createAuditLog(env, { action: NOTICE_REFUSED_ACTION, metadata: { ...nameOf(work), reason } });
		return true;
	} catch (failure) {
		log.error("inbound.notice_refused_unrecorded", { error: failure });
		return false;
	}
}

/** Whether an administrator will be told; the alert counts the audit rows. */
async function recordGivenUp(env: CloudflareEnv, work: InboundWork, error: unknown): Promise<boolean> {
	if (error instanceof NoticeRefusedError) return recordRefused(env, work, error.message);
	log.error("inbound.given_up", { ...nameOf(work), error });
	try {
		const metadata = { ...("to" in work ? { to: work.to } : {}), ...nameOf(work) };
		await createAuditLog(env, { action: RECEIVE_GIVEN_UP_ACTION, metadata });
		return true;
	} catch (failure) {
		log.error("inbound.given_up_unrecorded", { error: failure });
		return false;
	}
}

/** Between two looks while a restore that stopped half way waits for somebody, which can take days. */
const HALF_POLL_SECONDS = 10 * 60;

/**
 * Keeps mail until the database is restored, however long that takes: the time does not count for
 * `RECEIVE_WAIT_LIMIT_MS`, which starts afresh afterwards.
 */
async function hold(env: CloudflareEnv, work: InboundWork, { state }: DatabaseState, final: boolean): Promise<void> {
	const { waitingSince, ...rest } = work;
	const held = { ...rest, heldSince: work.heldSince ?? waitingSince ?? Date.now() } as InboundWork;
	const delaySeconds = state === "half" ? HALF_POLL_SECONDS : RESTORE_POLL_SECONDS;
	try {
		await env.INBOUND_QUEUE.send(held, { contentType: "json", delaySeconds });
	} catch (refused) {
		if (final) await recordGivenUp(env, work, refused);
		throw refused;
	}
	log.info("inbound.held", { ...nameOf(work), reason: "restore", delaySeconds });
}

/**
 * Does the work. "done" when nothing is left that a restore could undo: a mail's row can go, a notice's mail waits by
 * itself. Else what is to be written down once no restore was in the way, if anything.
 */
async function doWork(
	env: CloudflareEnv,
	work: InboundWork,
	attempt: { finalAttempt: boolean; waiting: boolean },
): Promise<"done" | { refused: string | null }> {
	if (!isProviderNotice(work)) {
		await processInboundMessage(env, work, attempt);
		return { refused: null };
	}
	const refused = await processHeldNotice(env, work);
	return refused === null ? "done" : { refused };
}

/** A notice that is done with gives its place back. */
async function release(env: CloudflareEnv, work: InboundWork): Promise<void> {
	if (isProviderNotice(work)) await leavePlace(env, work.place);
}

/**
 * What follows work that failed while no restore was in the way: one more try of the queue or one more round, or the
 * end, once that is written down.
 */
async function failRound(
	env: CloudflareEnv,
	work: InboundWork,
	error: unknown,
	{ final, waited }: { final: boolean; waited: number },
): Promise<void> {
	const outOfTime = waited >= RECEIVE_WAIT_LIMIT_MS;
	if (!final && (outOfTime || work.waitingSince === undefined)) throw error;
	if (outOfTime && (await recordGivenUp(env, work, error))) {
		await release(env, work);
		throw error;
	}
	const delaySeconds = nextRoundDelaySeconds(waited);
	try {
		await env.INBOUND_QUEUE.send(
			{ ...work, waitingSince: work.waitingSince ?? Date.now() },
			{ contentType: "json", delaySeconds },
		);
	} catch (refused) {
		// The queue tries this delivery again while it still may; after that nobody would hear of the message.
		if (final && !outOfTime) await recordGivenUp(env, work, refused);
		throw refused;
	}
	log.warn("inbound.waiting", { ...nameOf(work), delaySeconds, error });
}

/**
 * The inbound queue's consumer, on both runtimes and for every way mail comes in. The queue itself tries a message four
 * times within about half a minute and then drops it. So the last of those tries queues the same message again, to be
 * tried once per round (`nextRoundDelaySeconds`) until it is delivered or `RECEIVE_WAIT_LIMIT_MS` has passed. It names
 * the same raw object, from which the stored row's id is made, so however many copies run, one is stored.
 *
 * While the database is restored, or half restored, no mailbox may be there: the message is held until that is over. One
 * that a restore overtook is held too, delivered or not, because its row may go with the others; if the row is there
 * afterwards, nothing is stored again.
 *
 * `final` says the queue will not try this delivery again.
 */
export async function runInboundQueueMessage(
	env: CloudflareEnv,
	payload: InboundWork,
	{ final }: { final: boolean },
): Promise<void> {
	const waited = payload.waitingSince === undefined ? 0 : Date.now() - payload.waitingSince;
	const outOfTime = waited >= RECEIVE_WAIT_LIMIT_MS;
	const firstRound = payload.waitingSince === undefined;
	const since = Date.now();
	/** Whether the restore that is under way, or was since this began, takes the message over. */
	const heldFor = async (database: DatabaseState) => {
		if (wasWholeSince(database, since)) return false;
		await hold(env, payload, database, final);
		return true;
	};
	// A state that cannot be read is a failure like any other below.
	const before = await databaseState(env).catch(() => null);
	if (before && before.state !== "whole" && (await heldFor(before))) return;
	let after: DatabaseState;
	let result: Awaited<ReturnType<typeof doWork>>;
	try {
		const attempt = { finalAttempt: final && outOfTime, waiting: final && firstRound };
		result = await doWork(env, payload, attempt);
		if (result === "done") return await release(env, payload);
		after = await databaseState(env);
	} catch (error) {
		const now = await databaseState(env).catch(() => null);
		if (now && (await heldFor(now))) return;
		await failRound(env, payload, error, { final, waited });
		return;
	}
	if (await heldFor(after)) return;
	// Not done with until the administrator can see it.
	if (result.refused && !(await recordRefused(env, payload, result.refused)))
		return failRound(env, payload, new NoticeRefusedError(result.refused), { final, waited });
	await release(env, payload);
}
