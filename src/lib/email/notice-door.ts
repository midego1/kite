import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { appSettings } from "@/db/schema";
import { parseSesNotification, safeEqual, type SnsEnvelope } from "@/lib/aws/ses-notification";
import { getSesReceivingState } from "@/lib/aws/ses-receiving";
import { sha256Hex } from "@/lib/aws/sigv4";
import type { NotedReceiving } from "@/lib/backups/restore-job-types";
import { databaseStateOf, wasWholeSince } from "@/lib/backups/restore-job-utils";
import { readRestoreJob } from "@/lib/backups/restore-job-store";
import { getResendWebhookSecret } from "@/lib/domains/resend-receiving";
import {
	isFreshNotice,
	isReceivedEvent,
	isSvixSignature,
	parseObject,
	RESEND_NOT_SET_UP,
	type NoticeAnswer,
	type ProviderNotice,
} from "@/lib/email/provider-notice-utils";
import { verifySvixSignature } from "@/lib/email/svix";
import { createLogger } from "@/lib/logger.mjs";
import { isSealed, openSetting } from "@/lib/security/secret-box";

const log = createLogger("inbound");

/**
 * What a restore writes down before it empties the tables, so that a provider's notice can still be told from anything
 * else: a hash of the SES token, and Resend's secret only as it stands encrypted in the database. Never throws; what
 * could not be read is left out, which reads as not known.
 */
export async function noteReceiving(env: CloudflareEnv): Promise<NotedReceiving> {
	const noted: NotedReceiving = {};
	try {
		const [row] = await getDb(env)
			.select({ secret: appSettings.resendWebhookSecret })
			.from(appSettings)
			.where(eq(appSettings.id, "default"))
			.limit(1);
		const sealed = isSealed(row?.secret) && env.APP_ENCRYPTION_KEY?.trim() ? row!.secret! : null;
		noted.resend = { setUp: !!row?.secret, ...(sealed ? { sealedSecret: sealed } : {}) };
		const state = await getSesReceivingState(env);
		noted.ses = { tokenHash: state ? await sha256Hex(state.token) : null };
	} catch (error) {
		log.warn("inbound.receiving_not_noted", { error });
	}
	return noted;
}

/** Whether the token is the one of our subscription; null when nothing tells. */
async function isOurSesToken(
	env: CloudflareEnv,
	token: string,
	noted: NotedReceiving | undefined,
): Promise<boolean | null> {
	const now = await getSesReceivingState(env).catch(() => null);
	if (now && safeEqual(token, now.token)) return true;
	if (!noted?.ses) return null;
	const { tokenHash } = noted.ses;
	return !!tokenHash && safeEqual(await sha256Hex(token), tokenHash);
}

/** Whether the URL holds a token that is surely wrong, so its body need not be read. */
export async function isForeignSesToken(env: CloudflareEnv, token: string): Promise<boolean> {
	const since = Date.now();
	let failure: unknown;
	try {
		const state = await getSesReceivingState(env);
		if (state && safeEqual(token, state.token)) return false;
	} catch (error) {
		failure = error;
	}
	const job = (await readRestoreJob(env.BUCKET))?.job ?? null;
	if (!wasWholeSince(databaseStateOf(job), since)) return (await isOurSesToken(env, token, job?.receiving)) === false;
	if (failure) throw failure;
	return true;
}

/** What to do with a notice while the database cannot say: answer it, or hold it, proven to be the provider's or not. */
type Door = { answer: NoticeAnswer } | { proven: boolean };

const refuse = (status: number, error: string): Door => ({ answer: { status, body: { error } } });
const IGNORED: Door = { answer: { status: 200, body: { ignored: true } } };

function isSesMail(message: unknown): boolean {
	try {
		return !!parseSesNotification(String(message ?? ""));
	} catch {
		return false;
	}
}

async function checkSes(
	env: CloudflareEnv,
	{ token, body }: Extract<ProviderNotice, { provider: "ses" }>,
	noted: NotedReceiving | undefined,
): Promise<Door> {
	const ours = await isOurSesToken(env, token, noted);
	const envelope = parseObject(body) as SnsEnvelope | null;
	const isMail = envelope?.Type === "Notification" && isSesMail(envelope.Message);
	if (ours !== false && (isMail || envelope?.Type === "SubscriptionConfirmation")) return { proven: !!ours };
	if (!ours) return refuse(403, "Forbidden");
	return envelope ? IGNORED : refuse(400, "Invalid body");
}

async function checkResend(
	env: CloudflareEnv,
	{ signature, body, cameInAt }: Extract<ProviderNotice, { provider: "resend" }>,
	noted: NotedReceiving | undefined,
): Promise<Door> {
	const { setUp = true, sealedSecret } = noted?.resend ?? {};
	// Not to be opened (another key, a damaged value) is like not noted.
	const kept = sealedSecret ? await openSetting(env, sealedSecret).catch(() => null) : null;
	const now = await getResendWebhookSecret(env).catch(() => null);
	if (!setUp && !now) return { answer: RESEND_NOT_SET_UP };
	for (const secret of [kept, now]) {
		if (!secret || !(await verifySvixSignature(secret, signature, body, undefined, cameInAt).catch(() => false)))
			continue;
		const event = parseObject(body);
		if (!event) return refuse(400, "Invalid body");
		return isReceivedEvent(event) ? { proven: true } : IGNORED;
	}
	const maybe = !kept && isSvixSignature(signature) && isFreshNotice(signature.timestamp, cameInAt);
	return maybe && isReceivedEvent(parseObject(body)) ? { proven: false } : refuse(401, "Invalid signature");
}

/**
 * Looks at a notice before it is held. What cannot be the provider's gets the answer it gets at any other time. One that
 * may be, but cannot be proven (no key to encrypt with, or a restore that an older release began), is held within the
 * limits of `held-notices.ts`.
 */
export function checkAtTheDoor(
	env: CloudflareEnv,
	notice: ProviderNotice,
	noted: NotedReceiving | undefined,
): Promise<Door> {
	return notice.provider === "ses" ? checkSes(env, notice, noted) : checkResend(env, notice, noted);
}
