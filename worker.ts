import { traceHttp } from "./src/lib/trace.mjs";
import { recordMetric, statusClass } from "./src/lib/metrics.mjs";
import { routeTemplate } from "./src/lib/metrics-route-utils";
import { createLogger } from "./src/lib/logger.mjs";

import vinextHandler from "vinext/server/fetch-handler";
import { newInboundRawKey, storeRawToR2, type InboundQueueMessage } from "./src/lib/email/inbound";
import { enqueueOrDiscard } from "./src/lib/email/inbound-enqueue";
import { runInboundQueueMessage } from "./src/lib/email/inbound-queue";
import { resumeLeftBehindRequests } from "./src/lib/agent/email/process";
import { failOverdueSends, runOutboundQueueMessage } from "./src/lib/email/outbound-queue";
import {
	INBOUND_QUEUE_PAYLOAD_TOO_LARGE_REASON,
	inboundQueuePayloadTooLarge,
} from "./src/lib/email/inbound-queue-utils";
import type { OutboundQueueMessage } from "./src/lib/email/send";
import {
	describeQueueMessage,
	isFinalQueueAttempt,
	isInboundQueueMessage,
	isWebhookRetryMessage,
	queueMetric,
} from "./worker-utils";
import { processWebhookRetry, type WebhookRetryMessage } from "./src/lib/email/webhooks";
import { processMailboxPurge } from "./src/lib/mailboxes/delete";
import { isMailboxPurgeMessage } from "./src/lib/mailboxes/delete-utils";
import { resolveIncomingMail, forwardMessage, NO_ROUTE, NO_ROUTE_REJECT_REASON } from "./src/lib/email/incoming";
import { authorizeRealtimeConnect } from "./src/lib/realtime/connect";
import { setRealtimeHeaders } from "./src/lib/realtime/hub-utils";
import { inboundAttachmentLimitReasonFromRaw } from "./src/lib/email/inbound-attachments";
import { checkCsrf } from "./src/lib/security/csrf";
import {
	buildContentSecurityPolicy,
	createCspNonce,
	DOCUMENT_OPENER_POLICY,
	isDocumentPath,
} from "./src/lib/security/headers";
import { getAccountForwardingDestination, wasForwardedByKite } from "./src/lib/email/account-forwarding";
import { processBackupRunMessage, runScheduledDatabaseBackup } from "./src/lib/backups/runner";
import { isBackupRunMessage } from "./src/lib/backups/queue-utils";
import { processBackupObjectsMessage } from "./src/lib/backups/objects";
import { isBackupObjectsMessage } from "./src/lib/backups/objects-utils";
import { processRestoreMessage, runRestoreMaintenance } from "./src/lib/backups/restore-job";
import { isRestoreJobMessage } from "./src/lib/backups/restore-job-utils";
import { runStorageMigrationMaintenance } from "./src/lib/storage/migration";
import { processStorageQueueMessage, runColdStorageSweep, runStorageColdMaintenance } from "./src/lib/storage/cold";
import { runAttachmentJobMaintenance } from "./src/lib/email/attachment-storage-jobs";
import { processMailStorageMessage } from "./src/lib/email/storage-queue";
import { processAppendSent } from "./src/lib/external-accounts/submit";
import { isAppendSentMessage } from "./src/lib/external-accounts/submit-utils";
import { failStaleBackups } from "./src/lib/backups/service";
import { processAgentQueueMessage } from "./src/lib/agent/queue";
import { runAgentMaintenance } from "./src/lib/agent/maintenance";
import { drainDeleteTombstones, runEmbeddingDrainBatches } from "./src/lib/semantic/indexer";
import { runSemanticBackfillTick } from "./src/lib/semantic/backfill";
import { runTrashRetention } from "./src/lib/email/trash-retention";
import { sweepOrphanedRawMail } from "./src/lib/email/raw-sweeper";
import { sweepHeldPlaces } from "./src/lib/email/held-notices";
import {
	MAIL_CHANGES_FREQUENT_BUDGET_MS,
	pruneMailChanges,
	pruneMcpToolCallAudit,
	runDatabasePruning,
} from "./src/lib/maintenance/pruning";
import { refreshPlannerStatistics } from "./src/lib/maintenance/planner-statistics";
import { clearMcpOAuthSuccessors } from "./src/lib/mcp/oauth/service";
import { runOperationalAlerts } from "./src/lib/alerts/run";
import { runTelemetryHeartbeat } from "./src/lib/telemetry/heartbeat";
import { eraseIdleExternalCredentials } from "./src/lib/external-accounts/retention";
import { resumeAuthRechecks } from "./src/lib/external-accounts/auth-recheck";
import { planExternalSync, processExternalAccountMessage } from "./src/lib/external-accounts/sync";
import { dispatchModuleQueueMessage, runModuleCronTasks } from "./src/lib/modules/background";
import { maybeAutoApplyPendingMigrations } from "./src/lib/migrations/auto-apply";
import { queueRetryDelaySeconds } from "./src/lib/migrations/pending";
import { storageConnectOrigins } from "./src/lib/storage";
import { withStorage } from "./src/lib/storage/router";
import { trustedCloudflareAuthenticationResults } from "./src/lib/spam/authentication-results-utils";
import { completeRawHeaderValues } from "./src/lib/email/raw-headers";
import { fetchWithD1Session } from "./src/lib/d1-session";
export { RealtimeHub } from "./src/lib/realtime/hub";

const logger = createLogger("worker");

/**
 * The forwards that keep a copy (a forward rule with a copy, account forwarding), once the message is stored and
 * queued. They never throw: the message is already Kite's, and a thrown error would make the sender deliver it again.
 */
async function forwardCopies(
	env: CloudflareEnv,
	message: ForwardableEmailMessage,
	ruleDestination: string | null,
): Promise<void> {
	try {
		if (ruleDestination) await forwardMessage(env, message, ruleDestination);
		if (await wasForwardedByKite(env, (name) => message.headers.get(name))) return;
		const destination = await getAccountForwardingDestination(env, message.to);
		if (destination) await forwardMessage(env, message, destination);
	} catch (error) {
		logger.error("inbound.copy_forward_failed", { rawSize: message.rawSize, error });
	}
}

/**
 * vinext reads the nonce from the request's Content-Security-Policy header and
 * puts it on the scripts it renders; the root layout reads `x-nonce` for its own.
 */
async function renderDocumentWithCsp(request: Request, env: CloudflareEnv, ctx: ExecutionContext): Promise<Response> {
	const dev = process.env.NODE_ENV !== "production";
	const nonce = dev ? undefined : createCspNonce();
	// Client-side navigation keeps the first document's policy, so every document lists the store origins.
	const policy = buildContentSecurityPolicy({ nonce, dev, connectSources: await storageConnectOrigins(env) });
	const headers = new Headers(request.headers);
	headers.set("Content-Security-Policy", policy);
	if (nonce) headers.set("x-nonce", nonce);
	else headers.delete("x-nonce");
	const response = await vinextHandler.fetch(new Request(request, { headers }), env, ctx);
	if (response.status === 101) return response;
	const withPolicy = new Response(response.body, response);
	withPolicy.headers.set("Content-Security-Policy", policy);
	withPolicy.headers.set("Cross-Origin-Opener-Policy", DOCUMENT_OPENER_POLICY);
	return withPolicy;
}

async function handleFetch(request: Request, env: CloudflareEnv, ctx: ExecutionContext): Promise<Response> {
	const url = new URL(request.url);
	if (url.pathname === "/api/realtime") {
		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
			return new Response("Expected WebSocket upgrade", { status: 426 });
		}
		// A browser's session cookie from this site, or a native app's access token (`authorizeRealtimeConnect`).
		const caller = await authorizeRealtimeConnect(env, request);
		if (!caller.ok) return new Response(caller.error, { status: caller.status, headers: caller.headers });

		const hub = env.REALTIME.getByName(caller.userId);
		const hubRequest = new Request("https://kite-realtime/connect", request);
		// The hub checks this credential is still live before it sends the socket anything.
		setRealtimeHeaders(hubRequest.headers, caller.userId, caller.credential);
		return hub.fetch(hubRequest);
	}

	const csrfRejection = checkCsrf(request, env.APP_URL);
	if (csrfRejection) return csrfRejection;

	if (!isDocumentPath(url.pathname)) return vinextHandler.fetch(request, env, ctx);
	return renderDocumentWithCsp(request, withStorage(env), ctx);
}

/**
 * Browser requests run on a D1 session so D1 can serve their reads from read replicas (src/lib/d1-session.ts); the
 * email, queue and scheduled handlers below keep the raw binding (the primary) on purpose.
 */
function handleFetchWithD1Session(request: Request, env: CloudflareEnv, ctx: ExecutionContext): Promise<Response> {
	return fetchWithD1Session(request, env, (sessionRequest, sessionEnv) => handleFetch(sessionRequest, sessionEnv, ctx));
}

export default {
	async fetch(request: Request, env: CloudflareEnv, ctx: ExecutionContext) {
		if (!new URL(request.url).pathname.startsWith("/api/")) return handleFetchWithD1Session(request, env, ctx);
		const name = routeTemplate(new URL(request.url).pathname);
		return traceHttp(
			request,
			(traced) => handleFetchWithD1Session(traced, env, ctx),
			logger,
			({ status, durationMs, failed }) =>
				recordMetric(env.METRICS, {
					event: "http",
					service: "kite",
					name,
					detail: request.method,
					statusClass: statusClass(status),
					status,
					durationMs,
					outcome: failed ? "exception" : "ok",
					version: env.CF_VERSION_METADATA?.id ?? "",
				}),
		);
	},

	async email(message: ForwardableEmailMessage, rawEnv: CloudflareEnv, _ctx: ExecutionContext) {
		const env = withStorage(rawEnv);
		// Where the handler stopped and which R2 object it wrote, for the failure log.
		let stage: "route" | "read_raw" | "forward" | "store" | "enqueue" = "route";
		let rawR2Key: string | undefined;
		try {
			if (message.rawSize > 25 * 1024 * 1024) {
				message.setReject(
					"Message rejected: raw email exceeds the 25 MiB receiving limit. Send a download link instead.",
				);
				return;
			}
			// Domain routing rules are resolved here rather than in the queue because reject and
			// forward can only be actioned on the live ForwardableEmailMessage.
			const decision = await resolveIncomingMail(env, message.from, message.to);

			// Only a lookup that worked: when it failed (null) the message is stored and the queue resolves it again.
			if (decision === NO_ROUTE) {
				message.setReject(NO_ROUTE_REJECT_REASON);
				return;
			}
			if (decision?.action === "reject") {
				message.setReject(decision.rejectReason ?? "Message rejected by routing rule");
				return;
			}
			stage = "read_raw";
			const raw = await new Response(message.raw).arrayBuffer();
			// Limits and unreadable MIME fail the same way on every retry, so they are refused at once.
			const attachmentLimitReason = await inboundAttachmentLimitReasonFromRaw(raw);
			if (attachmentLimitReason) {
				message.setReject(attachmentLimitReason);
				return;
			}

			// A forward rule without a copy forwards first: once it went out there is nothing to store. A failed forward
			// is stored, so mail is never silently lost.
			stage = "forward";
			const forwardTo = decision?.action === "forward" ? (decision.forwardTo ?? null) : null;
			const keepCopy = decision?.action === "forward" && decision.keepCopy;
			if (forwardTo && !keepCopy && (await forwardMessage(env, message, forwardTo))) return;

			const key = newInboundRawKey();
			const payload: InboundQueueMessage = {
				from: message.from,
				to: message.to,
				rawR2Key: key,
				headers: Object.fromEntries(message.headers),
				authenticationResults: trustedCloudflareAuthenticationResults(
					message.headers.get("authentication-results"),
					completeRawHeaderValues(raw, "authentication-results"),
				),
			};
			if (inboundQueuePayloadTooLarge(payload)) {
				message.setReject(INBOUND_QUEUE_PAYLOAD_TOO_LARGE_REASON);
				return;
			}
			stage = "store";
			await storeRawToR2(env, message.from, message.to, raw, key);
			// Only a key that was written is logged on failure.
			rawR2Key = key;
			stage = "enqueue";
			await enqueueOrDiscard(env, payload);
			// Stored and queued: from here on nothing may throw, or the sender would retry a message Kite already has.
			// So copies are forwarded only now, and a retry never forwards a message twice.
			await forwardCopies(env, message, keepCopy ? forwardTo : null);
		} catch (err) {
			logger.error("inbound.enqueue_failed", { stage, rawSize: message.rawSize, rawR2Key, error: err });
			// setReject bounces permanently. A throw is taken as a temporary failure, so the sender retries: Cloudflare
			// does not document the reply, this follows what upstream Mailflare observed (docs/operations.md).
			throw err;
		}
	},

	async queue(batch: MessageBatch, rawEnv: CloudflareEnv): Promise<void> {
		const env = withStorage(rawEnv);
		// With AUTO_APPLY_MIGRATIONS set, pending migrations are applied before the batch runs, so
		// inbound mail is not queued against a schema that is still a release behind.
		await maybeAutoApplyPendingMigrations(env);
		for (const msg of batch.messages) {
			const started = performance.now();
			const version = env.CF_VERSION_METADATA?.id ?? "";
			const final = isFinalQueueAttempt(msg.attempts);
			try {
				if (isInboundQueueMessage(msg.body)) {
					await runInboundQueueMessage(env, msg.body, { final });
				} else if (await processAgentQueueMessage(env, msg.body, { final })) {
					// Draft and triage jobs both run through the agent dispatcher.
				} else if (await processExternalAccountMessage(env, msg.body)) {
					// A connected account's check or write-back (core, so it runs whatever modules are on).
				} else if ((await dispatchModuleQueueMessage(env, batch.queue, msg.body)).handled) {
					// A module's message kind: the registry routes it and an off module's message is acked.
				} else if (isWebhookRetryMessage(msg.body)) {
					await processWebhookRetry(env, msg.body as WebhookRetryMessage);
				} else if (isMailboxPurgeMessage(msg.body)) {
					await processMailboxPurge(env, msg.body);
				} else if (isBackupRunMessage(msg.body)) {
					await processBackupRunMessage(env, msg.body);
				} else if (isBackupObjectsMessage(msg.body)) {
					await processBackupObjectsMessage(env, msg.body, { final });
				} else if (isRestoreJobMessage(msg.body)) {
					await processRestoreMessage(env, msg.body);
				} else if (await processStorageQueueMessage(env, msg.body)) {
					// A storage migration or cold storage sweep batch.
				} else if (await processMailStorageMessage(env, msg.body, { final })) {
					// An attachment storage batch, or what a storage outage left to do.
				} else if (isAppendSentMessage(msg.body)) {
					await processAppendSent(env, msg.body);
				} else if (
					typeof msg.body === "object" &&
					msg.body !== null &&
					(msg.body as { kind?: unknown }).kind === "email.scheduled"
				) {
					await runOutboundQueueMessage(env, msg.body as OutboundQueueMessage, { final });
				} else {
					throw new Error("Unknown queue message type");
				}
				msg.ack();
				recordMetric(
					env.METRICS,
					queueMetric(msg.body, batch.queue, "ack", Math.round(performance.now() - started), msg.attempts, version),
				);
			} catch (err) {
				logger.error("queue.processing_failed", {
					queue: batch.queue,
					messageId: msg.id,
					attempts: msg.attempts,
					...describeQueueMessage(msg.body),
					error: err,
				});
				recordMetric(
					env.METRICS,
					queueMetric(msg.body, batch.queue, "retry", Math.round(performance.now() - started), msg.attempts, version),
				);
				// The consumer retries rather than drops. A failure while migrations are pending waits
				// longer, so an admin applying them still keeps the message (max_retries is 3 either way).
				msg.retry({ delaySeconds: await queueRetryDelaySeconds(env.DB) });
			}
		}
	},

	async scheduled(controller: ScheduledController, rawEnv: CloudflareEnv, ctx: ExecutionContext) {
		const env = withStorage(rawEnv);
		if (controller.cron === "0 2 * * *") {
			const now = new Date(controller.scheduledTime);
			// Prune after the backup so the snapshot still holds the rows being removed.
			ctx.waitUntil(
				runScheduledDatabaseBackup(env, now)
					.catch((error) => logger.error("backup.scheduled_failed", { error }))
					.then(() => runDatabasePruning(env, now))
					.catch((error) => logger.error("database.pruning_failed", { error }))
					// Query planner statistics, after the deletes they should describe. Never throws.
					.then(() => refreshPlannerStatistics(env)),
			);
			// Usage statistics: does nothing unless the owner kept them on (at setup, on the notice or after its start
			// day). Never throws.
			ctx.waitUntil(runTelemetryHeartbeat(env, now));
			// Connected accounts: passwords Kite may no longer use for 30 days are erased.
			ctx.waitUntil(
				eraseIdleExternalCredentials(env, now).catch((error) =>
					logger.error("external.credentials_erase_failed", { error }),
				),
			);
			// Raw MIME nothing references a day after intake (a message the queue gave up on).
			ctx.waitUntil(sweepOrphanedRawMail(env, now).catch((error) => logger.error("email.raw_sweep_failed", { error })));
			// What notices held during a restore left behind.
			ctx.waitUntil(sweepHeldPlaces(env).catch((error) => logger.error("inbound.places_sweep_failed", { error })));
			// Cold storage: starts a fresh sweep for every class with an enabled rule (docs/specs/drive-storage.md §10).
			ctx.waitUntil(
				runColdStorageSweep(env, now).catch((error) => logger.error("storage.cold_sweep_failed", { error })),
			);
		}
		// Only the 5-minute trigger: both crons fire at 02:00 and a backup may still be running then.
		if (controller.cron === "*/5 * * * *") {
			const now = new Date(controller.scheduledTime);
			ctx.waitUntil(
				// Recover interrupted backups before evaluating alerts, so a backup
				// that never finished is reported as failed rather than staying quiet.
				failStaleBackups(env, now)
					.then((count) => {
						if (count) logger.warn("backup.stale_marked_failed", { count });
					})
					.catch((error) => logger.error("backup.stale_recover_failed", { error }))
					.then(() => runOperationalAlerts(env, now))
					.catch((error) => logger.error("alerts.evaluation_failed", { error })),
			);
			// Mail that still waits a day after its time is marked failed, so its author learns that it did not go out.
			ctx.waitUntil(
				failOverdueSends(env, now).catch((error) => logger.error("outbound.overdue_check_failed", { error })),
			);
			ctx.waitUntil(
				resumeLeftBehindRequests(env, now).catch((error) => logger.error("assistant_email.resume_failed", { error })),
			);
			// One audit row per MCP tool call: pruned in bounded batches every five minutes so heavy use cannot outgrow it.
			ctx.waitUntil(
				pruneMcpToolCallAudit(env, now).catch((error) => logger.error("mcp.audit_pruning_failed", { error })),
			);
			// The mail change log grows with every message write: what expired since is pruned within minutes too.
			ctx.waitUntil(
				pruneMailChanges(env, now, undefined, MAIL_CHANGES_FREQUENT_BUDGET_MS).catch((error) =>
					logger.error("mail.changes_pruning_failed", { error }),
				),
			);
			// MCP over OAuth: a refresh's sealed grace pair is dropped within minutes of its one-minute window.
			ctx.waitUntil(
				clearMcpOAuthSuccessors(env, now).catch((error) => logger.error("mcp.oauth_successor_clear_failed", { error })),
			);
			ctx.waitUntil(
				runStorageMigrationMaintenance(env, now).catch((error) =>
					logger.error("storage.migration_maintenance_failed", { error }),
				),
			);
			ctx.waitUntil(
				runStorageColdMaintenance(env, now).catch((error) =>
					logger.error("storage.cold_maintenance_failed", { error }),
				),
			);
			// An attachment storage job whose batches stopped arriving (a lost message, a deploy) is sent again.
			ctx.waitUntil(
				runAttachmentJobMaintenance(env, now).catch((error) =>
					logger.error("attachment.storage_job_maintenance_failed", { error }),
				),
			);
			// Connected accounts whose check for new mail is due get one queued run each.
			ctx.waitUntil(planExternalSync(env, now).catch((error) => logger.error("external.sync_plan_failed", { error })));
			// An authentication recheck whose run died gets queued again, as the payment scan's own safety net does.
			ctx.waitUntil(
				resumeAuthRechecks(env, now).catch((error) =>
					logger.error("external.auth_recheck_maintenance_failed", { error }),
				),
			);
			// Revives a restore whose invocation died and removes uploaded backup files left behind.
			ctx.waitUntil(
				runRestoreMaintenance(env, now).catch((error) => logger.error("backup.restore_maintenance_failed", { error })),
			);
			// Search by meaning: 4 drain batches (about 128 messages) per tick, and one backfill page. Tombstones
			// drain here too, directly, so a deleted message's vectors are never left searchable only because
			// runEmbeddingDrainBatches's own gate (the kill switch, a revoked external-provider opt-in) is closed.
			ctx.waitUntil(
				drainDeleteTombstones(env).catch((error) => logger.error("search.embedding_tombstone_drain_failed", { error })),
			);
			ctx.waitUntil(
				runEmbeddingDrainBatches(env, 4).catch((error) => logger.error("search.embedding_drain_failed", { error })),
			);
			ctx.waitUntil(
				runSemanticBackfillTick(env).catch((error) => logger.error("search.embedding_backfill_failed", { error })),
			);
		}
		ctx.waitUntil(runAgentMaintenance(env));
		ctx.waitUntil(runTrashRetention(env, new Date(controller.scheduledTime)));
		ctx.waitUntil(runModuleCronTasks(env, controller.cron, new Date(controller.scheduledTime)));
	},
} satisfies ExportedHandler<CloudflareEnv>;
