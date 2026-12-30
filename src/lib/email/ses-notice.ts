import { requireAwsConfig } from "@/lib/aws/config";
import { deleteObject, getObject } from "@/lib/aws/s3";
import { getSesReceivingState, SES_OBJECT_PREFIX } from "@/lib/aws/ses-receiving";
import { databaseState } from "@/lib/backups/restore-job-store";
import { wasWholeSince } from "@/lib/backups/restore-job-utils";
import { intakeProviderMail } from "@/lib/email/provider-intake";
import { parseSesNotification, safeEqual, type SesNotification, type SnsEnvelope } from "@/lib/aws/ses-notification";
import { verifySnsSignature } from "@/lib/aws/sns-signature";
import type { NoticeAnswer } from "@/lib/email/provider-notice-utils";
import { createLogger } from "@/lib/logger.mjs";

const logger = createLogger("inbound");
const LOG_INTERVAL_MS = 10 * 60_000;
let unsignedLoggedAt = -Infinity;

/** SES's verdicts when SNS signed the notification and it names the object SES stored for it; else null. */
async function trustedVerdicts(envelope: SnsEnvelope, notification: SesNotification, region: string) {
	const signed = await verifySnsSignature(envelope, region);
	if (!signed && Date.now() - unsignedLoggedAt >= LOG_INTERVAL_MS) {
		unsignedLoggedAt = Date.now();
		logger.error("ses.notification_signature_invalid", { effect: "authentication_unknown" });
	}
	const ownKey = !!notification.messageId && notification.key === `${SES_OBJECT_PREFIX}${notification.messageId}`;
	return signed && ownKey ? notification.authenticationResults : null;
}

/** Whether the URL holds a token that is surely wrong, so its body need not be read. */
export async function isForeignSesToken(env: CloudflareEnv, token: string): Promise<boolean> {
	const since = Date.now();
	const state = await getSesReceivingState(env);
	return !(state && safeEqual(token, state.token)) && wasWholeSince(await databaseState(env), since);
}

const answer = (body: Record<string, unknown>, status = 200): NoticeAnswer => ({ status, body });

/**
 * A notification Amazon SNS posted about mail SES received, or its request to confirm the subscription.
 *
 * Delivery is guarded by the secret token in the URL that only the subscription we created knows,
 * the topic ARN matching ours, and the message itself being read from our own S3 bucket with our
 * credentials, so a forged notification cannot inject content. SES's SPF, DKIM and DMARC verdicts
 * travel in the notification itself, so they count only when SNS's signature verifies
 * (`verifySnsSignature`, certificate pinned to `sns.<region>.amazonaws.com`) and the object key is
 * the one SES derives from that notification's message id. Otherwise the mail is still delivered,
 * with the sender's authentication unknown, and the failure is logged.
 */
export async function handleSesNotice(
	env: CloudflareEnv,
	{ token, body, heldSince }: { token: string; body: string; heldSince?: number },
): Promise<NoticeAnswer> {
	const state = await getSesReceivingState(env);
	if (!state || !safeEqual(token, state.token)) return { ...answer({ error: "Forbidden" }, 403), notSetUp: !state };

	let envelope: SnsEnvelope;
	try {
		envelope = JSON.parse(body) as SnsEnvelope;
	} catch {
		return answer({ error: "Invalid body" }, 400);
	}
	if (envelope.TopicArn !== state.topicArn) return answer({ error: "Unknown topic" }, 403);

	if (envelope.Type === "SubscriptionConfirmation") {
		const url = envelope.SubscribeURL ? new URL(envelope.SubscribeURL) : null;
		if (!url || url.protocol !== "https:" || !/^sns\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname)) {
			return answer({ error: "Invalid subscription URL" }, 400);
		}
		const confirmed = await fetch(url);
		return answer({ confirmed: confirmed.ok }, confirmed.ok ? 200 : 502);
	}
	if (envelope.Type !== "Notification") return answer({ ignored: true });

	const notification = parseSesNotification(envelope.Message ?? "");
	if (!notification) return answer({ ignored: true });
	if (notification.bucket !== state.bucket || !notification.key.startsWith(SES_OBJECT_PREFIX)) {
		return answer({ error: "Unexpected object" }, 400);
	}

	const config = await requireAwsConfig(env);
	if (notification.virusFailed) {
		await deleteObject(config, state.bucket, notification.key);
		return answer({ dropped: "Message failed the virus scan" });
	}
	const raw = await getObject(config, state.bucket, notification.key);
	const result = await intakeProviderMail(env, {
		provider: "ses",
		from: notification.from,
		recipients: notification.recipients,
		raw,
		headers: notification.headers,
		authenticationResults: await trustedVerdicts(envelope, notification, state.region),
		heldSince,
	});
	// Only after intake succeeded: a failure above returns 500 so SNS retries with the object intact.
	await deleteObject(config, state.bucket, notification.key);
	return answer(result);
}
