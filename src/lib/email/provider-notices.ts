import { databaseState } from "@/lib/backups/restore-job-store";
import { wasWholeSince } from "@/lib/backups/restore-job-utils";
import { RESTORE_POLL_SECONDS } from "@/lib/backups/utils";
import { INBOUND_QUEUE_PAYLOAD_TOO_LARGE_REASON, inboundQueuePayloadTooLarge } from "@/lib/email/inbound-queue-utils";
import type { NoticeAnswer, ProviderNotice } from "@/lib/email/provider-notice-utils";
import { handleResendNotice } from "@/lib/email/resend-notice";
import { handleSesNotice } from "@/lib/email/ses-notice";
import { createLogger } from "@/lib/logger.mjs";

const log = createLogger("inbound");

function handle(env: CloudflareEnv, notice: ProviderNotice): Promise<NoticeAnswer> {
	return notice.provider === "ses" ? handleSesNotice(env, notice) : handleResendNotice(env, notice);
}

/**
 * Answers a provider's webhook. While the database is restored, the settings that prove the notice and the domains it is
 * for may be missing, so a refusal says nothing, and a provider tries again for a short time only (SNS) or not at all.
 * The notice is put on the inbound queue then, unchecked, and handled with every check once the restore is over
 * (`processHeldNotice`); the mail itself stays at the provider until that is done.
 */
export async function receiveProviderNotice(env: CloudflareEnv, notice: ProviderNotice): Promise<NoticeAnswer> {
	const since = Date.now();
	let answer: NoticeAnswer | null = null;
	let failure: unknown;
	if ((await databaseState(env)).state === "whole") {
		try {
			answer = await handle(env, notice);
			if (answer.status < 300) return answer;
		} catch (error) {
			failure = error;
		}
		if (wasWholeSince(await databaseState(env), since)) {
			if (answer) return answer;
			throw failure;
		}
	}
	// Without a signature it can never be proven, so it is not worth a place in the queue.
	if (notice.provider === "resend" && Object.values(notice.signature).some((part) => !part))
		return { status: 401, body: { error: "Invalid signature" } };
	const held: ProviderNotice = { ...notice, heldSince: since };
	if (inboundQueuePayloadTooLarge(held))
		return { status: 503, body: { error: INBOUND_QUEUE_PAYLOAD_TOO_LARGE_REASON } };
	await env.INBOUND_QUEUE.send(held, { contentType: "json", delaySeconds: RESTORE_POLL_SECONDS });
	log.info("inbound.held", { provider: notice.provider, reason: "restore" });
	return { status: 200, body: { held: true } };
}

/**
 * A notice that was held, once the database is back. Throws while the provider or the storage is in the way, and while
 * receiving through the provider is not set up in the data that was put back: then an administrator can still do it.
 * Answers whether it is done for good. Its mail is on the queue as a message of its own then, and SES's copy is gone, so
 * it must not be handled again; a refusal still may be, when another restore took the settings away.
 */
export async function processHeldNotice(env: CloudflareEnv, notice: ProviderNotice): Promise<boolean> {
	const { status, body, notSetUp } = await handle(env, notice);
	if (status < 300) return true;
	const reason = `${notice.provider} notice: ${String(body.error)}`;
	if (status >= 500 || notSetUp) throw new Error(reason);
	log.warn("inbound.notice_refused", { provider: notice.provider, status, reason });
	return false;
}
