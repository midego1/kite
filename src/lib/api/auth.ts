import { NextResponse } from "next/server";
import { isAdmin } from "@/lib/auth/admin";
import { getCurrentUser } from "@/lib/auth/cookies";
import type { SessionUser } from "@/lib/auth/types";
import { authenticateApiKeyValue, hasScope } from "@/lib/api/key-auth";
import type { ApiAuthResult } from "@/lib/api/key-auth-types";
import { authenticateAppToken, bearerAppToken } from "@/lib/api/app-token";
import { appAuthenticateHeader, oauthIssuer, type AppOAuthScope } from "@/lib/mcp/oauth/utils";

export type { ApiAuthResult };

export async function authenticateApiKey(
	env: CloudflareEnv,
	authorization: string | null,
): Promise<ApiAuthResult | null> {
	if (!authorization?.startsWith("Bearer ")) return null;
	return authenticateApiKeyValue(env, authorization.slice(7));
}

export const requireScope = hasScope;

/**
 * Session auth for route handlers. `requireUser` throws a bare Error, which Next turns into
 * a 500; this returns a proper 401 response instead so unauthenticated callers get the right
 * status.
 */
export async function requireSessionUser(env: CloudflareEnv, request: Request) {
	const user = await getCurrentUser(env, request);
	if (!user) {
		return { user: null, error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) } as const;
	}
	return { user, error: null } as const;
}

/**
 * Session auth plus a role check: 401 without a session, 403 when `allow` rejects the user.
 * Pass `isPrimaryAdmin` (or another predicate from `@/lib/auth/admin`) for owner-only routes.
 */
export async function requireSessionAdmin(
	env: CloudflareEnv,
	request: Request,
	allow: (user: SessionUser) => boolean = isAdmin,
) {
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth;
	if (!allow(auth.user)) {
		return { user: null, error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) } as const;
	}
	return { user: auth.user, error: null } as const;
}

/**
 * Session auth, or a native app's OAuth access token holding `scope` (`authenticateAppToken`): the one place a route
 * reads an app token, for the routes an app may call besides JMAP (`APP_TOKEN_ROUTES` in `tests/route-auth.test.mjs`,
 * which names the scope of every method). Calendar and Drive reach it through `authorizeCalendarRequest` and
 * `requireDriveUser`. An app token that is invalid answers 401, one without `scope` 403, both with the app resource's
 * `WWW-Authenticate` challenge (RFC 6750 §3.1, RFC 9728 §5.1). Anything else, cookie or session Bearer, is
 * `requireSessionUser`. This helper does not check the session mutation origin. An unsafe request under `/api` (but
 * `CSRF_EXEMPT_API_PREFIXES`) already passes the front door's origin check (`checkCsrf` in `worker.ts`, the same rule
 * in `server/index.ts`), which lets a bearer token through since a browser never sends one by itself; Drive checks it
 * again in `requireDriveUser`. A route elsewhere that changes something on a cookie session must call
 * `hasValidSessionMutationOrigin` itself.
 */
export async function requireSessionOrAppUser(env: CloudflareEnv, request: Request, scope: AppOAuthScope) {
	const token = bearerAppToken(request);
	if (!token) {
		const auth = await requireSessionUser(env, request);
		return auth.error ? auth : ({ user: auth.user, app: null, error: null } as const);
	}
	const issuer = oauthIssuer(env.APP_URL, request.url);
	const app = await authenticateAppToken(env, request, token);
	if (!app?.app)
		return {
			user: null,
			error: NextResponse.json(
				{ error: "Unauthorized" },
				{ status: 401, headers: { "WWW-Authenticate": appAuthenticateHeader(issuer, "invalid_token") } },
			),
		} as const;
	if (!app.app.scopes.includes(scope))
		return {
			user: null,
			error: NextResponse.json(
				{ error: `This app was not allowed ${scope}` },
				{ status: 403, headers: { "WWW-Authenticate": appAuthenticateHeader(issuer, "insufficient_scope", scope) } },
			),
		} as const;
	return { user: app.user, app: app.app, error: null } as const;
}
