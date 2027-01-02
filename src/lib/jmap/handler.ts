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
import { appComposeFacts, withAppCompose } from "./module-utils";
import { getOutboundAttachmentMaxMb } from "@/lib/email/attachment-policy";
import { processRequest, sessionState, validateRequest } from "./processor";
import { buildSession } from "./session";
import { unreadableFileAnswer } from "@/lib/storage/out-of-reach";
import { eventSource } from "./event-source";
import type { JmapContext, JmapModuleSurface } from "./types";

/** An app that may send learns what its composer follows; only the session reads it, never each request. */
async function withComposeFacts(
	env: CloudflareEnv,
	auth: ApiAuthResult,
	modules: JmapModuleSurface | undefined,
): Promise<JmapModuleSurface | undefined> {
	if (!modules || !auth.app?.scopes.includes("mail:send")) return modules;
	const compose = appComposeFacts(auth.user.undoSendSeconds, await getOutboundAttachmentMaxMb(env));
	return { ...modules, capabilities: withAppCompose(modules.capabilities, compose) };
}

const JSON_HEADERS = {
	"Content-Type": "application/json; charset=utf-8",
	"Cache-Control": "no-store",
	...corsHeaders(),
};

/** `/jmap/download/{accountId}/{blobId}/{name}`: 404 for a blob that is gone, 503 for one that is out of reach. */
async function downloadBlob(ctx: JmapContext, url: URL, download: RegExpMatchArray): Promise<Response> {
	const [, accountId, blobId, rawName] = download;
	if (decodeURIComponent(accountId) !== ctx.accountId)
		return new Response("Not found", { status: 404, headers: corsHeaders() });
	let blob: Awaited<ReturnType<typeof readBlob>>;
	try {
		blob = await readBlob(ctx, decodeURIComponent(blobId));
	} catch (error) {
		const unreadable = unreadableFileAnswer(error);
		if (!unreadable) throw error;
		return problemResponse("serverUnavailable", unreadable.status, unreadable.error, {}, unreadable.headers);
	}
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
		ctx.modules = await withComposeFacts(env, auth, ctx.modules);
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
	if (download && request.method === "GET") return downloadBlob(ctx, url, download);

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
		// The stream outlives its request: the hub, or the stream itself without one, checks its credential again.
		return eventSource(env, request, ctx, auth, url);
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
