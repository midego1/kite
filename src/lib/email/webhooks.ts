import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import type { AppDatabase } from "@/db";
import { webhookDeliveries, webhooks } from "@/db/schema";
import { newId } from "@/lib/ids";
import { isActiveAccount } from "@/lib/auth/account-active";
import { outboundFetch } from "@/lib/security/outbound-fetch";
import { assertPublicHttpUrl } from "@/lib/security/outbound-url";
import { openSetting } from "@/lib/security/secret-box";
import { recordMetric, statusClass } from "@/lib/metrics.mjs";
import { isNodeRuntime } from "@/lib/runtime";
import { isModuleEnabled } from "@/lib/modules/state";
import { moduleDisabledNote, WEBHOOK_EVENT_CATALOG, webhookEventOwner } from "@/lib/modules/webhook-events-utils";

/** Any event in the registry list: the core message events and every module's events. */
export type WebhookEventType = string;

/** Retry work is carried on the existing outbound queue so no new binding is required. */
export type WebhookRetryMessage = {
	kind: "webhook.retry";
	deliveryId: string;
};

export type WebhookDeliveryStatus = "pending" | "delivered" | "failed" | "retrying" | "exhausted";

type WebhookRow = typeof webhooks.$inferSelect;
type DeliveryRow = typeof webhookDeliveries.$inferSelect;

const REQUEST_TIMEOUT_MS = 10_000;
const ACCOUNT_DISABLED_NOTE = "Account is disabled";
const WEBHOOK_DISABLED_NOTE = "Webhook is disabled";
const MAX_RESPONSE_SNIPPET = 500;

/** Exponential backoff, capped at one hour: 1m, 2m, 4m, 8m, 16m... */
export function getRetryDelaySeconds(attempt: number): number {
	return Math.min(60 * 2 ** Math.max(attempt - 1, 0), 3600);
}

export function parseWebhookEvents(events: string): string[] {
	try {
		const parsed = JSON.parse(events);
		return Array.isArray(parsed) ? parsed.filter((e): e is string => typeof e === "string") : [];
	} catch {
		return [];
	}
}

export async function dispatchWebhooks(
	env: CloudflareEnv,
	userId: string,
	eventType: WebhookEventType,
	payload: Record<string, unknown>,
	options?: { queued?: boolean },
): Promise<void> {
	const db = getDb(env);
	const hooks = await db.select().from(webhooks).where(eq(webhooks.userId, userId));
	// Webhooks send mail content outside, so they stop with their owner's account.
	if (!hooks.some((hook) => hook.enabled) || !(await isActiveAccount(db, userId))) return;

	for (const hook of hooks) {
		if (!hook.enabled) continue;
		if (!parseWebhookEvents(hook.events).includes(eventType)) continue;

		try {
			const body = JSON.stringify({ type: eventType, data: payload });
			const delivery = await createDelivery(db, hook.id, eventType, body);
			// A queued first attempt leaves the caller's request: a slow endpoint never holds it up.
			if (options?.queued && (await enqueueFirstAttempt(env, delivery.id))) continue;
			await attemptDelivery(env, db, hook, delivery);
		} catch (error) {
			console.error(`Webhook dispatch failed for ${hook.id}`, error);
		}
	}
}

type PendingDelivery = Pick<DeliveryRow, "id" | "payload" | "eventType" | "attempts">;

async function createDelivery(
	db: AppDatabase,
	webhookId: string,
	eventType: string,
	payload: string,
): Promise<PendingDelivery> {
	const id = newId("whd");
	await db.insert(webhookDeliveries).values({
		id,
		webhookId,
		eventType,
		payload,
		status: "pending",
		attempts: 0,
	});
	return { id, payload, eventType, attempts: 0 };
}

/** Runs one delivery attempt and records the outcome, scheduling a retry when it fails. */
async function attemptDelivery(
	env: CloudflareEnv,
	db: AppDatabase,
	hook: WebhookRow,
	delivery: PendingDelivery,
	options?: { scheduled?: boolean },
): Promise<WebhookDeliveryStatus> {
	const refusal = await deliveryRefusal(db, hook, options);
	if (refusal) return dropDelivery(db, delivery, refusal);
	if (await dropForDisabledModule(db, delivery, env)) return "failed";

	const attempts = delivery.attempts + 1;
	const startedAt = Date.now();
	const now = new Date();

	let responseStatus: number | null = null;
	let error: string | null = null;

	try {
		const url = await assertPublicHttpUrl(env, hook.url);
		const signature = await signPayload((await openSetting(env, hook.secret)) ?? "", delivery.payload);
		const res = await outboundFetch(env)(url, {
			method: "POST",
			redirect: "manual",
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			headers: {
				"Content-Type": "application/json",
				"X-Email-Platform-Signature": signature,
				"X-Email-Platform-Event": delivery.eventType,
				"X-Email-Platform-Delivery": delivery.id,
				"X-Email-Platform-Attempt": String(attempts),
			},
			body: delivery.payload,
		});
		responseStatus = res.status;
		if (!res.ok) {
			error = (await readResponseSnippet(res)) || `Endpoint responded with ${res.status}`;
		}
	} catch (err) {
		error = err instanceof Error ? err.message : "Request failed";
	}

	const durationMs = Date.now() - startedAt;
	const delivered = !error;
	const canRetry = !delivered && attempts < hook.maxAttempts;
	const status: WebhookDeliveryStatus = delivered ? "delivered" : canRetry ? "retrying" : "exhausted";
	const nextRetryAt = canRetry ? new Date(Date.now() + getRetryDelaySeconds(attempts) * 1000) : null;

	await db
		.update(webhookDeliveries)
		.set({
			status,
			attempts,
			responseStatus,
			error: error ? error.slice(0, MAX_RESPONSE_SNIPPET) : null,
			durationMs,
			lastAttemptAt: now,
			nextRetryAt,
		})
		.where(eq(webhookDeliveries.id, delivery.id));

	recordMetric(env.METRICS, {
		event: "webhook",
		service: isNodeRuntime(env) ? "node" : "kite",
		name: delivery.eventType,
		outcome: status,
		statusClass: statusClass(responseStatus ?? 0),
		status: responseStatus ?? 0,
		durationMs,
		attempts,
		version: env.CF_VERSION_METADATA?.id ?? "",
	});

	if (canRetry) {
		await scheduleRetry(env, delivery.id, getRetryDelaySeconds(attempts));
	}

	return status;
}

/**
 * Why a delivery must not call its endpoint: the owner's account is disabled (webhooks send mail content outside),
 * or a retry was queued before the webhook was switched off. A manual retry is the owner asking for it.
 */
async function deliveryRefusal(
	db: AppDatabase,
	hook: WebhookRow,
	options?: { scheduled?: boolean },
): Promise<string | null> {
	if (!(await isActiveAccount(db, hook.userId))) return ACCOUNT_DISABLED_NOTE;
	return options?.scheduled && !hook.enabled ? WEBHOOK_DISABLED_NOTE : null;
}

/** Ends a delivery without calling the endpoint. The row keeps its payload for a later manual retry. */
async function dropDelivery(db: AppDatabase, delivery: PendingDelivery, note: string): Promise<"failed"> {
	await db
		.update(webhookDeliveries)
		.set({ status: "failed", error: note, lastAttemptAt: new Date(), nextRetryAt: null })
		.where(eq(webhookDeliveries.id, delivery.id));
	return "failed";
}

/**
 * A delivery of a module's event is not sent while that module is off, and the retry that was waiting for it
 * stops. The row keeps its payload, so a manual retry works once the module is back on.
 */
async function dropForDisabledModule(db: AppDatabase, delivery: PendingDelivery, env: CloudflareEnv): Promise<boolean> {
	const owner = webhookEventOwner(WEBHOOK_EVENT_CATALOG, delivery.eventType);
	if (!owner || (await isModuleEnabled(env, owner))) return false;
	await db
		.update(webhookDeliveries)
		.set({
			status: "failed",
			error: moduleDisabledNote(WEBHOOK_EVENT_CATALOG, delivery.eventType),
			lastAttemptAt: new Date(),
			nextRetryAt: null,
		})
		.where(eq(webhookDeliveries.id, delivery.id));
	return true;
}

/** Hands a new delivery to the queue; false when it could not, and the caller then sends it itself. */
async function enqueueFirstAttempt(env: CloudflareEnv, deliveryId: string): Promise<boolean> {
	const message: WebhookRetryMessage = { kind: "webhook.retry", deliveryId };
	try {
		await env.OUTBOUND_QUEUE.send(message);
		return true;
	} catch (error) {
		console.error(`Failed to queue webhook delivery ${deliveryId}`, error);
		return false;
	}
}

async function scheduleRetry(env: CloudflareEnv, deliveryId: string, delaySeconds: number): Promise<void> {
	const message: WebhookRetryMessage = { kind: "webhook.retry", deliveryId };
	try {
		await env.OUTBOUND_QUEUE.send(message, { delaySeconds });
	} catch (error) {
		console.error(`Failed to schedule webhook retry for ${deliveryId}`, error);
	}
}

/** Queue consumer entry point for scheduled retries. */
export async function processWebhookRetry(env: CloudflareEnv, message: WebhookRetryMessage): Promise<void> {
	await runDelivery(env, message.deliveryId, { scheduled: true });
}

/**
 * Runs (or re-runs) a delivery. Used by the retry queue and by the manual retry button.
 * Returns null when the delivery or its webhook no longer exists.
 */
export async function runDelivery(
	env: CloudflareEnv,
	deliveryId: string,
	options?: { userId?: string; scheduled?: boolean },
): Promise<{ status: WebhookDeliveryStatus } | null> {
	const db = getDb(env);
	const [delivery] = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, deliveryId)).limit(1);
	if (!delivery) return null;

	const [hook] = await db.select().from(webhooks).where(eq(webhooks.id, delivery.webhookId)).limit(1);
	if (!hook) return null;
	if (options?.userId && hook.userId !== options.userId) return null;

	return { status: await attemptDelivery(env, db, hook, delivery, { scheduled: options?.scheduled }) };
}

/** Sends a synthetic event so an operator can verify an endpoint from the UI. */
export async function sendTestDelivery(
	env: CloudflareEnv,
	hook: WebhookRow,
): Promise<{ deliveryId: string; status: WebhookDeliveryStatus }> {
	const db = getDb(env);
	const body = JSON.stringify({
		type: "message.inbound",
		test: true,
		data: {
			messageId: "test",
			from: "postmaster@example.com",
			to: "inbox@example.com",
			subject: "Kite test delivery",
		},
	});
	const delivery = await createDelivery(db, hook.id, "message.inbound", body);
	const status = await attemptDelivery(env, db, hook, delivery);
	return { deliveryId: delivery.id, status };
}

async function readResponseSnippet(res: Response): Promise<string> {
	try {
		const text = await res.text();
		return text.trim().slice(0, MAX_RESPONSE_SNIPPET);
	} catch {
		return "";
	}
}

async function signPayload(secret: string, body: string): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
	return Array.from(new Uint8Array(sig))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}
