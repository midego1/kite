import { authenticateAppToken, bearerAppToken } from "@/lib/api/app-token";
import { getUserFromSession } from "@/lib/auth/session";
import { appAuthenticateHeader, hashOAuthToken, oauthIssuer } from "@/lib/mcp/oauth/utils";
import { getAllowedMutationHosts, isAllowedMutationRequest } from "@/lib/security/csrf";
import type { RealtimeCredential } from "./hub-utils";
import { realtimeSessionKey } from "./sessions";
import { getSessionTokenFromRequest } from "./utils";

export type RealtimeConnect =
	| { ok: true; userId: string; credential: RealtimeCredential }
	| { ok: false; status: 401 | 403; error: string; headers?: Record<string, string> };

/**
 * Who opens `/api/realtime`, for worker.ts and the Node server alike.
 *
 * A native app sends its access token as `Authorization: Bearer kite_at_…` (B3 of the macOS plan): it needs `mail:read`,
 * and its socket is bound to that token, so it stops at once when the token expires, its grant is revoked or the
 * account is disabled. A bearer token is no ambient credential, so it needs no origin check; an invalid one answers 401
 * with the app resource's challenge (RFC 6750 §3.1), and the cookie is not looked at then.
 *
 * Anything else is a browser: the `ep_session` cookie, from this site only (the origin check ignores an
 * `Authorization` header here, since the cookie is what is used), bound to that session.
 */
export async function authorizeRealtimeConnect(env: CloudflareEnv, request: Request): Promise<RealtimeConnect> {
	const appToken = bearerAppToken(request);
	if (appToken) {
		const auth = await authenticateAppToken(env, request, appToken);
		if (!auth?.app) {
			const challenge = appAuthenticateHeader(oauthIssuer(env.APP_URL, request.url), "invalid_token");
			return { ok: false, status: 401, error: "Unauthorized", headers: { "WWW-Authenticate": challenge } };
		}
		if (!auth.app.scopes.includes("mail:read"))
			return { ok: false, status: 403, error: "This app was not allowed mail:read" };
		return {
			ok: true,
			userId: auth.userId,
			credential: { kind: "app", key: await hashOAuthToken(appToken), scopes: [...auth.app.scopes] },
		};
	}
	const allowed = isAllowedMutationRequest({
		authorization: null,
		fetchSite: request.headers.get("Sec-Fetch-Site"),
		origin: request.headers.get("Origin"),
		allowedHosts: getAllowedMutationHosts(request.headers.get("Host") ?? new URL(request.url).host, env.APP_URL),
	});
	if (!allowed) return { ok: false, status: 403, error: "Invalid origin" };
	const token = getSessionTokenFromRequest(request);
	const user = token ? await getUserFromSession(env, token) : null;
	if (!token || !user || user.disabled) return { ok: false, status: 401, error: "Unauthorized" };
	return {
		ok: true,
		userId: user.id,
		credential: { kind: "session", key: await realtimeSessionKey(token), scopes: [] },
	};
}
