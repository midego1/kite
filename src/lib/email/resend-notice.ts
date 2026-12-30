import { getResendWebhookSecret } from "@/lib/domains/resend-receiving";
import { getEmailAddress } from "@/lib/email/address";
import { getResendApiKey } from "@/lib/email/outbound-provider";
import { intakeProviderMail } from "@/lib/email/provider-intake";
import { resendDelivery, resendRecipients } from "@/lib/email/provider-intake-utils";
import type { NoticeAnswer, ProviderNotice } from "@/lib/email/provider-notice-utils";
import { getReceivedEmail } from "@/lib/email/resend-api";
import { verifySvixSignature } from "@/lib/email/svix";

type ReceivedEvent = { type?: string; data?: { email_id?: string; id?: string } };

const answer = (body: Record<string, unknown>, status = 200): NoticeAnswer => ({ status, body });

/**
 * Resend's `email.received` event. It only names the message, so fetch
 * it, download the raw MIME and run it through the normal intake. Authenticated
 * by the Svix signature of the secret Resend returned when the webhook was created.
 */
export async function handleResendNotice(
	env: CloudflareEnv,
	{
		signature,
		body,
		cameInAt,
		heldSince,
	}: Pick<Extract<ProviderNotice, { provider: "resend" }>, "signature" | "body" | "cameInAt" | "heldSince">,
): Promise<NoticeAnswer> {
	const secret = await getResendWebhookSecret(env);
	if (!secret) return answer({ error: "Resend receiving is not set up" }, 503);
	if (!(await verifySvixSignature(secret, signature, body, undefined, cameInAt)))
		return answer({ error: "Invalid signature" }, 401);

	let event: ReceivedEvent;
	try {
		event = JSON.parse(body) as ReceivedEvent;
	} catch {
		return answer({ error: "Invalid body" }, 400);
	}
	if (event.type !== "email.received") return answer({ ignored: true });
	const emailId = event.data?.email_id ?? event.data?.id;
	if (!emailId) return answer({ error: "Missing email id" }, 400);

	const apiKey = await getResendApiKey(env);
	const email = await getReceivedEmail(apiKey, emailId);
	const download = email.raw?.download_url;
	if (!download) return answer({ error: "Resend did not provide the raw message" }, 502);
	const rawResponse = await fetch(download);
	if (!rawResponse.ok) return answer({ error: "Could not download the raw message" }, 502);

	const result = await intakeProviderMail(env, {
		provider: "resend",
		from: getEmailAddress(email.from),
		recipients: resendRecipients(email),
		raw: await rawResponse.arrayBuffer(),
		delivery: resendDelivery(email),
		heldSince,
	});
	return answer(result);
}
