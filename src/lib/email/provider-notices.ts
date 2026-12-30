import { readRestoreJob } from "@/lib/backups/restore-job-store";
import { databaseStateOf, wasWholeSince } from "@/lib/backups/restore-job-utils";
import { RESTORE_POLL_SECONDS } from "@/lib/backups/utils";
import { leavePlace, takePlace } from "@/lib/email/held-notices";
import { INBOUND_QUEUE_PAYLOAD_TOO_LARGE_REASON, inboundQueuePayloadTooLarge } from "@/lib/email/inbound-queue-utils";
import { checkAtTheDoor } from "@/lib/email/notice-door";
import { NoticeRefusedError, type NoticeAnswer, type ProviderNotice } from "@/lib/email/provider-notice-utils";
import { handleResendNotice } from "@/lib/email/resend-notice";
import { handleSesNotice } from "@/lib/email/ses-notice";
import { createLogger } from "@/lib/logger.mjs";

const log = createLogger("inbound");

function handle(env: CloudflareEnv, notice: ProviderNotice): Promise<NoticeAnswer> {
	return notice.provider === "ses" ? handleSesNotice(env, notice) : handleResendNotice(env, notice);
}

/** Set by Cloudflare, and by the self-hosted server itself. */
export const clientAddress = (request: Request) => request.headers.get("cf-connecting-ip")?.trim() || "unknown";

const TRY_LATER: NoticeAnswer = { status: 503, body: { error: "Try again later" } };

/** Queues the notice for after the restore, an unproven one only while there is a place for it. */
async function hold(env: CloudflareEnv, notice: ProviderNotice, restoreId: string, address: string) {
	if (inboundQueuePayloadTooLarge(notice))
		return { status: 503, body: { error: INBOUND_QUEUE_PAYLOAD_TOO_LARGE_REASON } };
	let place: string | null = null;
	if (!notice.proven) {
		place = await takePlace(env, restoreId, address).catch((error: unknown) => {
			log.warn("inbound.place_unknown", { error });
			return null;
		});
		if (!place) {
			log.warn("inbound.notice_put_off", { provider: notice.provider });
			return TRY_LATER;
		}
	}
	try {
		const held: ProviderNotice = place ? { ...notice, place } : notice;
		await env.INBOUND_QUEUE.send(held, { contentType: "json", delaySeconds: RESTORE_POLL_SECONDS });
	} catch (error) {
		await leavePlace(env, place ?? undefined);
		throw error;
	}
	log.info("inbound.held", { provider: notice.provider, reason: "restore" });
	return { status: 200, body: { received: true } };
}

/**
 * Answers a provider's webhook. While the database is restored, the settings that prove the notice and the domains it is
 * for may be missing, so a refusal says nothing, and a provider tries again for a short time only: SNS a few times
 * within a minute or so, Resend for a day. A notice that is the provider's by what the restore wrote down before it began
 * (`checkAtTheDoor`) is put on the inbound queue and handled once the restore is over (`processHeldNotice`); the mail
 * itself stays at the provider until that is done.
 */
export async function receiveProviderNotice(
	env: CloudflareEnv,
	notice: ProviderNotice,
	address: string,
): Promise<NoticeAnswer> {
	const since = Date.now();
	const lastRestore = async () => (await readRestoreJob(env.BUCKET))?.job ?? null;
	let answer: NoticeAnswer | null = null;
	let failure: unknown;
	let job = await lastRestore();
	if (databaseStateOf(job).state === "whole") {
		try {
			answer = await handle(env, notice);
			if (answer.status < 300) return answer;
		} catch (error) {
			failure = error;
		}
		job = await lastRestore();
		if (wasWholeSince(databaseStateOf(job), since)) {
			if (answer) return answer;
			throw failure;
		}
	}
	const door = await checkAtTheDoor(env, notice, job?.receiving);
	if ("answer" in door) return door.answer;
	const restoreId = job?.recoveryOf?.id ?? job?.id ?? "none";
	return hold(env, { ...notice, heldSince: since, proven: door.proven }, restoreId, address);
}

/**
 * A notice that was held, once the database is back. Throws while the provider or the storage is in the way, and while
 * receiving through the provider is not set up in the data that was put back (`NoticeRefusedError`): then an
 * administrator can still do it. Answers null when it is done for good, since its mail is on the queue as a message of
 * its own then and SES's copy is gone, else why it was refused, which another restore can still change.
 */
export async function processHeldNotice(env: CloudflareEnv, notice: ProviderNotice): Promise<string | null> {
	const { status, body, notSetUp } = await handle(env, notice);
	if (status < 300) return null;
	const reason = String(body.error);
	if (notSetUp) throw new NoticeRefusedError(reason);
	if (status >= 500) throw new Error(`${notice.provider} notice: ${reason}`);
	return reason;
}
