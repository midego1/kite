import { processInboundMessage, type InboundQueueMessage } from "@/lib/email/inbound";
import { RECEIVE_GIVEN_UP_ACTION } from "@/lib/email/inbound-queue-utils";
import { nextRoundDelaySeconds, RECEIVE_WAIT_LIMIT_MS } from "@/lib/email/queue-wait-utils";
import { createLogger } from "@/lib/logger.mjs";
import { createAuditLog } from "@/lib/mailboxes/audit";

const log = createLogger("inbound");

async function recordGivenUp(env: CloudflareEnv, payload: InboundQueueMessage, error: unknown): Promise<void> {
	log.error("inbound.given_up", { rawR2Key: payload.rawR2Key, error });
	await createAuditLog(env, {
		action: RECEIVE_GIVEN_UP_ACTION,
		metadata: { to: payload.to, rawR2Key: payload.rawR2Key },
	}).catch((failure: unknown) => log.error("inbound.given_up_unrecorded", { error: failure }));
}

/**
 * The inbound queue's consumer, on both runtimes and for every way mail comes in. The queue itself tries a message four
 * times within about half a minute and then drops it. So the last of those tries queues the same message again, to be
 * tried once per round (`nextRoundDelaySeconds`) until it is delivered or `RECEIVE_WAIT_LIMIT_MS` has passed. It names
 * the same raw object, from which the stored row's id is made, so however many copies run, one is stored.
 *
 * `final` says the queue will not try this delivery again.
 */
export async function runInboundQueueMessage(
	env: CloudflareEnv,
	payload: InboundQueueMessage,
	{ final }: { final: boolean },
): Promise<void> {
	const waited = payload.waitingSince === undefined ? 0 : Date.now() - payload.waitingSince;
	const outOfTime = waited >= RECEIVE_WAIT_LIMIT_MS;
	const firstRound = payload.waitingSince === undefined;
	try {
		await processInboundMessage(env, payload, {
			finalAttempt: final && outOfTime,
			waiting: final && firstRound,
		});
	} catch (error) {
		if (outOfTime) {
			if (final) await recordGivenUp(env, payload, error);
			throw error;
		}
		if (firstRound && !final) throw error;
		const delaySeconds = nextRoundDelaySeconds(waited);
		// When this fails too, the error goes to the queue, which tries this delivery again while it still may.
		await env.INBOUND_QUEUE.send(
			{ ...payload, waitingSince: payload.waitingSince ?? Date.now() },
			{ contentType: "json", delaySeconds },
		);
		log.warn("inbound.waiting", { rawR2Key: payload.rawR2Key, delaySeconds, error });
	}
}
