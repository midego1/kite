import { getDb } from "@/db";
import { getContentDisposition } from "@/lib/http/content-disposition-utils";
import { authenticateApiRequest, hasScope } from "@/lib/api/key-auth";
import type { ApiAuthResult } from "@/lib/api/key-auth-types";
import { authenticateAppToken, bearerAppToken } from "@/lib/api/app-token";
import { appAuthenticateHeader, oauthIssuer } from "@/lib/mcp/oauth/utils";
import { jmapCallerMay } from "./app-scope-utils";
import { LIMITS } from "./constants";
import { corsHeaders, JmapError, problemResponse } from "./errors";
import { readBlob, storeUpload } from "./blobs";
import { loadJmapModules } from "./modules";
import { processRequest, sessionState, validateRequest } from "./processor";
import { buildSession } from "./session";
import { getEmailState, getMailboxState } from "./state";
import { STREAM_RECHECK_MS, streamCredentialCheck } from "./stream-auth";
import type { JmapContext } from "./types";

const JSON_HEADERS = {
	"Content-Type": "application/json; charset=utf-8",
	"Cache-Control": "no-store",
	...corsHeaders(),
};

/**
 * Entry point for every /jmap/* path and /.well-known/jmap. Returns null for
 * paths it does not own so the caller can fall through.
 */
export async function handleJmapRequest(request: Request, env: CloudflareEnv): Promise<Response | null> {
	const url = new URL(request.url);
	const path = url.pathname;

	if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
	if (path === "/.well-known/jmap") {
		return Response.redirect(`${url.origin}/jmap/session`, 301);
	}
	if (!path.startsWith("/jmap/")) return null;

	const auth = await authenticateJmap(request, env);
	if (auth instanceof Response) return auth;
	const ctx: JmapContext = {
		env,
		db: getDb(env),
		auth,
		accountId: auth.userId,
		origin: env.APP_URL?.trim() || url.origin,
		createdIds: {},
		modules: await loadJmapModules(env, auth),
	};

	if (path === "/jmap/session" && request.method === "GET") {
		return new Response(JSON.stringify(buildSession(ctx, await sessionState(ctx))), { headers: JSON_HEADERS });
	}

	if (path === "/jmap/api" && request.method === "POST") {
		const length = Number(request.headers.get("content-length") ?? 0);
		if (length > LIMITS.maxSizeRequest)
			return problemResponse("limit", 400, "Request too large", { limit: "maxSizeRequest" });
		let body: unknown;
		try {
			body = await request.json();
		} catch {
			return problemResponse("notJSON", 400, "Body is not valid JSON");
		}
		try {
			const response = await processRequest(ctx, validateRequest(body, ctx.modules));
			return new Response(JSON.stringify(response), { headers: JSON_HEADERS });
		} catch (error) {
			if (error instanceof JmapError) return problemResponse(error.type, 400, error.message, error.extra);
			throw error;
		}
	}

	const download = path.match(/^\/jmap\/download\/([^/]+)\/([^/]+)\/(.*)$/);
	if (download && request.method === "GET") {
		const [, accountId, blobId, rawName] = download;
		if (decodeURIComponent(accountId) !== ctx.accountId)
			return new Response("Not found", { status: 404, headers: corsHeaders() });
		const blob = await readBlob(ctx, decodeURIComponent(blobId));
		if (!blob) return new Response("Not found", { status: 404, headers: corsHeaders() });
		const name = decodeURIComponent(rawName) || blob.name || "blob";
		const type = url.searchParams.get("type") || blob.type;
		return new Response(blob.body, {
			headers: {
				"Content-Type": type,
				"Content-Length": String(blob.size),
				"Content-Disposition": getContentDisposition(name, false),
				"Cache-Control": "private, max-age=3600",
				"Content-Security-Policy": "default-src 'none'; sandbox",
				// The type comes from the client or the sender, so the browser must not sniff another one.
				"X-Content-Type-Options": "nosniff",
				...corsHeaders(),
			},
		});
	}

	const upload = path.match(/^\/jmap\/upload\/([^/]+)$/);
	if (upload && request.method === "POST") {
		if (decodeURIComponent(upload[1]) !== ctx.accountId)
			return problemResponse("accountNotFound", 404, "Unknown account");
		// Uploads become draft attachments or imported drafts: writing mail, which an app needs `mail:send` for.
		if (!jmapCallerMay(ctx.auth, "mail:send"))
			return problemResponse("forbidden", 403, "This app was not allowed mail:send");
		const type = request.headers.get("content-type") || "application/octet-stream";
		const disposition = request.headers.get("content-disposition") ?? "";
		const name = disposition.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i)?.[1] ?? null;
		const stored = await storeUpload(ctx, await request.arrayBuffer(), type, name ? decodeURIComponent(name) : null);
		if (!stored) return problemResponse("limit", 413, "Upload too large", { limit: "maxSizeUpload" });
		return new Response(JSON.stringify(stored), { status: 201, headers: JSON_HEADERS });
	}

	if (path === "/jmap/eventsource" && request.method === "GET") {
		// The stream outlives its request: its credential is checked again, cheaply, while it runs.
		return eventSource(ctx, url, streamCredentialCheck(env, request, auth));
	}

	return new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: JSON_HEADERS });
}

/**
 * The caller of a JMAP request, or the 401 or 403 to answer. An OAuth access token (`kite_at_…`) is only ever an app
 * token here and needs `mail:read`; anything else is an API key or app password with the `jmap` scope.
 */
async function authenticateJmap(request: Request, env: CloudflareEnv): Promise<ApiAuthResult | Response> {
	const appToken = bearerAppToken(request);
	const auth = appToken
		? await authenticateAppToken(env, request, appToken)
		: await authenticateApiRequest(env, request);
	if (!auth) {
		// RFC 9728 §5.1: a native app finds the app resource's metadata, and from it Kite's authorization server.
		const bearer = appAuthenticateHeader(oauthIssuer(env.APP_URL, request.url), appToken ? "invalid_token" : null);
		return new Response(JSON.stringify({ error: "Unauthorized" }), {
			status: 401,
			headers: { ...JSON_HEADERS, "WWW-Authenticate": `Basic realm="Kite JMAP", ${bearer}` },
		});
	}
	if (auth.app ? !jmapCallerMay(auth, "mail:read") : !hasScope(auth.scopes, "jmap")) {
		return new Response(JSON.stringify({ error: "This API key does not have the jmap scope" }), {
			status: 403,
			headers: JSON_HEADERS,
		});
	}
	return auth;
}

/**
 * Server-sent events. Kite has no per-account change log, so the stream
 * sends the current states on connect and again whenever they move, polling
 * every `ping` seconds (default 30, minimum 10) until the client leaves.
 * About once every `STREAM_RECHECK_MS`, on a timer of its own whatever the
 * `ping`, and again before an event when one is due, `stillAuthorized`
 * checks the credential, and the stream ends once it was revoked or expired
 * (an app token after its hour, a revoked sign-in or API key, a disabled
 * account): the client reconnects with a fresh token or not at all.
 */
function eventSource(ctx: JmapContext, url: URL, stillAuthorized: () => Promise<boolean>): Response {
	const ping = Math.max(Number(url.searchParams.get("ping") || 30), 10);
	const closeAfter = url.searchParams.get("closeafter") === "state";
	const encoder = new TextEncoder();
	let last = "";
	let timer: ReturnType<typeof setTimeout> | null = null;
	let recheckTimer: ReturnType<typeof setInterval> | null = null;
	let stopped = false;
	const clearTimers = () => {
		if (timer) clearTimeout(timer);
		if (recheckTimer) clearInterval(recheckTimer);
	};

	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			const end = () => {
				if (stopped) return;
				stopped = true;
				clearTimers();
				controller.close();
			};
			let checkedAt = Date.now();
			let checking: Promise<boolean> | null = null;
			// At most one check per STREAM_RECHECK_MS, whichever of the two timers asks first; an event due while it
			// runs waits for its answer.
			const authorized = (): Promise<boolean> => {
				if (checking) return checking;
				if (Date.now() - checkedAt < STREAM_RECHECK_MS) return Promise.resolve(true);
				checkedAt = Date.now();
				checking = stillAuthorized().finally(() => {
					checking = null;
				});
				return checking;
			};
			const emit = async () => {
				if (!(await authorized())) return end();
				const email = await getEmailState(ctx);
				const mailbox = await getMailboxState(ctx, email);
				if (stopped) return;
				const state = `${mailbox}|${email}`;
				if (state === last) {
					controller.enqueue(encoder.encode(`event: ping\ndata: {"interval": ${ping}}\n\n`));
				} else {
					last = state;
					const changed = { [ctx.accountId]: { Mailbox: mailbox, Email: email, Thread: email } };
					controller.enqueue(
						encoder.encode(`event: state\ndata: ${JSON.stringify({ "@type": "StateChange", changed })}\n\n`),
					);
					if (closeAfter) end();
				}
				// A failed check or state read ends the stream rather than leaving it open and silent.
				if (!stopped) timer = setTimeout(() => void emit().catch(end), ping * 1000);
			};
			await emit();
			if (!stopped)
				recheckTimer = setInterval(
					() =>
						void authorized().then((ok) => {
							if (!ok) end();
						}, end),
					STREAM_RECHECK_MS,
				);
		},
		cancel() {
			stopped = true;
			clearTimers();
		},
	});
	return new Response(stream, {
		headers: {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-store",
			Connection: "keep-alive",
			...corsHeaders(),
		},
	});
}
