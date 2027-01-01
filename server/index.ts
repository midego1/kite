import { createLogger } from "../src/lib/logger.mjs";
import { createTraceContext, logRequestCompleted } from "../src/lib/trace.mjs";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import { parse } from "node:url";
import next from "next";
import { WebSocketServer } from "ws";
import { authorizeRealtimeConnect } from "@/lib/realtime/connect";
import { hasAdminAccount } from "@/lib/auth/setup";
import { getAllowedMutationHosts, isAllowedMutationRequest, requiresCsrfCheck } from "@/lib/security/csrf";
import { isTrustProxyEnabled, resolveClientIp } from "@/lib/security/client-ip";
import {
	buildContentSecurityPolicy,
	createCspNonce,
	DOCUMENT_OPENER_POLICY,
	isDocumentPath,
} from "@/lib/security/headers";
import { storageConnectOrigins } from "@/lib/storage";
import { runInboundQueueMessage } from "@/lib/email/inbound-queue";
import { processAgentQueueMessage } from "@/lib/agent/queue";
import { dispatchModuleQueueMessage } from "@/lib/modules/background";
import { processExternalAccountMessage } from "@/lib/external-accounts/sync";
import { processMailStorageMessage } from "@/lib/email/storage-queue";
import { runOutboundQueueMessage } from "@/lib/email/outbound-queue";
import type { OutboundQueueMessage } from "@/lib/email/send";
import { processWebhookRetry, type WebhookRetryMessage } from "@/lib/email/webhooks";
import { processMailboxPurge } from "@/lib/mailboxes/delete";
import { isMailboxPurgeMessage } from "@/lib/mailboxes/delete-utils";
import { processBackupRunMessage } from "@/lib/backups/runner";
import { isBackupRunMessage } from "@/lib/backups/queue-utils";
import { processBackupObjectsMessage } from "@/lib/backups/objects";
import { isBackupObjectsMessage } from "@/lib/backups/objects-utils";
import { processRestoreMessage } from "@/lib/backups/restore-job";
import { isRestoreJobMessage } from "@/lib/backups/restore-job-utils";
import { processStorageQueueMessage } from "@/lib/storage/cold";
import { processAppendSent } from "@/lib/external-accounts/submit";
import { isAppendSentMessage } from "@/lib/external-accounts/submit-utils";
import { isInboundQueueMessage, isWebhookRetryMessage } from "../worker-utils";
import { whenAlone } from "./runtime/data-lock";
import { createNodeRuntime } from "./runtime/env";
import { resolveMaxHeaderSize } from "./runtime/http-limits-utils";
import { resumeInterruptedBackups } from "./runtime/interrupted-backups";
import { createOccasionalWarning, LIVE_CONNECTION_OPTIONS } from "./runtime/live-connections";
import { applyMigrations } from "./runtime/migrate";
import { answerPlainly, readAddress, traceOf } from "./runtime/plain-answer";
import { startScheduler } from "./runtime/scheduler";
import { startSmtpListener } from "./runtime/smtp";

/**
 * The self-hosted entrypoint: one Node process serving the Next app, the
 * realtime WebSocket, the SMTP listener, the job queues and the backup
 * schedule, the same jobs worker.ts spreads across Cloudflare products.
 */
const logger = createLogger("node-http");
const warnAboutLiveConnection = createOccasionalWarning();
const warnAboutRequest = createOccasionalWarning(logger);

async function main() {
	const port = Number(process.env.PORT ?? 3000);
	const host = process.env.HOST ?? "0.0.0.0";
	const dev = process.env.NODE_ENV !== "production";
	const runtime = createNodeRuntime();
	const { env } = runtime;
	globalThis.__kiteNodeEnv = env;

	const migrated = await applyMigrations(
		runtime.database,
		resolve(process.env.MIGRATIONS_DIR ?? join(process.cwd(), "drizzle", "migrations")),
		{ snapshotDir: join(runtime.dataDir, "backups", "pre-migration") },
	);
	if (migrated.length) console.log(`Applied ${migrated.length} migration(s): ${migrated.join(", ")}`);

	if (!dev && !env.SETUP_TOKEN && !(await hasAdminAccount(env))) {
		const token = randomUUID().replace(/-/g, "");
		(env as { SETUP_TOKEN?: string }).SETUP_TOKEN = token;
		console.log(
			`First-run setup needs a setup token. Open ${env.APP_URL ?? `http://localhost:${port}`}/setup?setup_token=${token} or set SETUP_TOKEN yourself.`,
		);
	}
	const trustProxy = isTrustProxyEnabled(process.env.TRUST_PROXY);

	// Before the queue is read and the schedule runs, so nothing in this process can be making a backup yet.
	// Also while the database is restored: the message then waits until that is over (`processBackupRunMessage`).
	whenAlone(runtime.dataDir, () => resumeInterruptedBackups(runtime.database.db, runtime.outboundQueue.name));

	runtime.inboundQueue.setConsumer(async (body, delivery) => {
		if (isInboundQueueMessage(body)) await runInboundQueueMessage(env, body, delivery);
		else await dispatchModuleQueueMessage(env, "inbound", body);
	});
	runtime.outboundQueue.setConsumer(async (body, delivery) => {
		if (isWebhookRetryMessage(body)) await processWebhookRetry(env, body as WebhookRetryMessage);
		else if (isMailboxPurgeMessage(body)) await processMailboxPurge(env, body);
		else if (isBackupRunMessage(body)) await processBackupRunMessage(env, body);
		else if (isBackupObjectsMessage(body)) await processBackupObjectsMessage(env, body, delivery);
		else if (isRestoreJobMessage(body)) await processRestoreMessage(env, body);
		else if (await processStorageQueueMessage(env, body)) {
			// A storage migration or cold storage sweep batch.
		} else if (await processMailStorageMessage(env, body, delivery)) {
			// An attachment storage batch, or what a storage outage left to do.
		} else if (isAppendSentMessage(body)) await processAppendSent(env, body);
		else if ((await dispatchModuleQueueMessage(env, "outbound", body)).handled) {
			// A module's own message kind, routed through the registry.
		} else await runOutboundQueueMessage(env, body as OutboundQueueMessage, delivery);
	});
	runtime.agentQueue.setConsumer(async (body, delivery) => {
		if (await processAgentQueueMessage(env, body, delivery)) return;
		if (await processExternalAccountMessage(env, body)) return;
		await dispatchModuleQueueMessage(env, "agent", body);
	});

	const app = next({ dev, dir: process.cwd(), hostname: host, port });
	const handle = app.getRequestHandler();
	await app.prepare();

	const answer = async (request: IncomingMessage, response: ServerResponse) => {
		const { url, error } = readAddress(request.url);
		if (!url) {
			warnAboutRequest("http.address_unreadable", error);
			answerPlainly(response, 400, "This address cannot be read.");
			return;
		}
		if ((request.url ?? "").startsWith("/api/")) {
			const trace = createTraceContext(headerValue(request, "traceparent"));
			request.headers.traceparent = trace.traceparent;
			response.setHeader("traceparent", trace.traceparent);
			const started = performance.now();
			response.once("finish", () =>
				logRequestCompleted(logger, {
					traceId: trace.traceId,
					spanId: trace.spanId,
					status: response.statusCode,
					durationMs: Math.round(performance.now() - started),
				}),
			);
		}
		const clientIp = resolveClientIp({
			trustProxy,
			socketAddress: request.socket.remoteAddress,
			cfConnectingIp: headerValue(request, "cf-connecting-ip"),
			forwardedFor: headerValue(request, "x-forwarded-for"),
		});
		// Application code reads these headers for rate limits and audit logs.
		request.headers["cf-connecting-ip"] = clientIp;
		request.headers["x-forwarded-for"] = clientIp;
		delete request.headers["x-real-ip"];

		if (
			requiresCsrfCheck(request.method ?? "GET", url.pathname ?? "/") &&
			!isBrowserRequestAllowed(request, env.APP_URL)
		) {
			response.writeHead(403, { "Content-Type": "application/json" });
			response.end(JSON.stringify({ error: "Cross-site request blocked" }));
			return;
		}
		if (!isDocumentPath(url.pathname ?? "/")) {
			await handle(request, response, url);
			return;
		}
		const connectSources = await storageConnectOrigins(env);
		// Next reads the nonce from the request's CSP header; the root layout reads x-nonce.
		const nonce = dev ? undefined : createCspNonce();
		const policy = buildContentSecurityPolicy({ nonce, dev, connectSources });
		request.headers["content-security-policy"] = policy;
		if (nonce) request.headers["x-nonce"] = nonce;
		else delete request.headers["x-nonce"];
		response.setHeader("Content-Security-Policy", policy);
		response.setHeader("Cross-Origin-Opener-Policy", DOCUMENT_OPENER_POLICY);
		await handle(request, response, url);
	};
	const server = createServer(
		{ maxHeaderSize: resolveMaxHeaderSize(process.env.MAX_HTTP_HEADER_SIZE) },
		(request, response) => {
			// A request that fails ends only itself.
			answer(request, response).catch((error) => {
				warnAboutRequest("http.request_failed", error, traceOf(response));
				answerPlainly(response, 500, "Something went wrong. Try again.");
			});
		},
	);

	const wss = new WebSocketServer(LIVE_CONNECTION_OPTIONS);
	server.on("upgrade", (request, socket, head) => {
		// For as long as the connection lasts: one that breaks off only ends itself.
		socket.on("error", () => socket.destroy());
		void (async () => {
			const { pathname } = parse(request.url ?? "/");
			if (pathname !== "/api/realtime") {
				// Next's own dev-mode HMR socket, or anything else, is not ours.
				if (dev) await app.getUpgradeHandler()(request, socket, head);
				else socket.destroy();
				return;
			}
			// A browser's session cookie from this site, or a native app's access token (`authorizeRealtimeConnect`).
			const caller = await authorizeRealtimeConnect(env, upgradeRequest(request));
			if (!caller.ok) {
				const extra = Object.entries(caller.headers ?? {}).map(([name, value]) => `${name}: ${value}\r\n`);
				const reason = caller.status === 401 ? "Unauthorized" : "Forbidden";
				socket.write(`HTTP/1.1 ${caller.status} ${reason}\r\n${extra.join("")}\r\n`);
				socket.destroy();
				return;
			}
			wss.handleUpgrade(request, socket, head, (ws) => runtime.realtime.attach(caller.userId, ws, caller.credential));
		})().catch((error) => {
			// A failed lookup must not leave the socket hanging.
			warnAboutLiveConnection("realtime.connect_failed", error);
			socket.destroy();
		});
	});

	server.listen(port, host, () => {
		console.log(`Kite listening on http://${host}:${port} (data in ${runtime.dataDir})`);
	});

	const smtpPort = Number(process.env.SMTP_INBOUND_PORT ?? 25);
	if (smtpPort > 0) {
		startSmtpListener(env, runtime.mailer, {
			port: smtpPort,
			host: process.env.SMTP_INBOUND_HOST,
			maxSize: Number(process.env.SMTP_MAX_SIZE ?? 36 * 1024 * 1024),
			hostname: process.env.MAIL_HOSTNAME,
			tls:
				process.env.SMTP_TLS_KEY && process.env.SMTP_TLS_CERT
					? { keyPath: process.env.SMTP_TLS_KEY, certPath: process.env.SMTP_TLS_CERT }
					: null,
		});
	}
	const stopScheduler = startScheduler(env);

	const shutdown = () => {
		stopScheduler();
		runtime.inboundQueue.stop();
		runtime.outboundQueue.stop();
		runtime.agentQueue.stop();
		server.close(() => process.exit(0));
		setTimeout(() => process.exit(0), 5000).unref();
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
}

/** The upgrade request as a fetch `Request`, with the headers the realtime check reads. */
function upgradeRequest(request: IncomingMessage): Request {
	const headers = new Headers();
	for (const name of ["authorization", "cookie", "host", "origin", "sec-fetch-site"]) {
		const value = headerValue(request, name);
		if (value !== null) headers.set(name, value);
	}
	return new Request(`http://${headerValue(request, "host") ?? "localhost"}${request.url ?? "/"}`, { headers });
}

function headerValue(request: IncomingMessage, name: string): string | null {
	const value = request.headers[name];
	return Array.isArray(value) ? value.join(", ") : (value ?? null);
}

/** Same-origin check for mutations (the realtime socket has its own, in `authorizeRealtimeConnect`). */
function isBrowserRequestAllowed(request: IncomingMessage, appUrl: string | undefined): boolean {
	return isAllowedMutationRequest({
		authorization: headerValue(request, "authorization"),
		fetchSite: headerValue(request, "sec-fetch-site"),
		origin: headerValue(request, "origin"),
		allowedHosts: getAllowedMutationHosts(headerValue(request, "host"), appUrl),
	});
}

main().catch((error) => {
	console.error("Kite failed to start", error);
	process.exit(1);
});
