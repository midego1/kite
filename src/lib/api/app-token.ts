import { and, eq, isNull, lt, or } from "drizzle-orm";
import { getDb } from "@/db";
import { apiKeys, users } from "@/db/schema";
import { parseScopes } from "@/lib/api-keys";
import type { ApiAuthResult } from "@/lib/api/key-auth-types";
import { primaryDatabase } from "@/lib/d1-session-utils";
import { grantOfAccessToken } from "@/lib/mcp/oauth/service";
import {
	appResourceUrl,
	isAppScopeSet,
	oauthIssuer,
	OAUTH_ACCESS_TOKEN_PREFIX,
	type AppOAuthScope,
} from "@/lib/mcp/oauth/utils";

const LAST_USED_WRITE_INTERVAL_MS = 60_000;

/** Whether an `Authorization` header carries an OAuth access token (`kite_at_…`) rather than a key or a session. */
export function bearerAppToken(request: Request): string | null {
	const authorization = request.headers.get("Authorization") ?? "";
	if (!authorization.startsWith("Bearer ")) return null;
	const token = authorization.slice(7).trim();
	return token.startsWith(OAUTH_ACCESS_TOKEN_PREFIX) ? token : null;
}

/**
 * An app token's principal: the access token of an OAuth grant bound to this Kite's app resource (`/app`, RFC 8707),
 * live, of a user who is not disabled, holding app scopes only. A token bound to `/mcp` never passes, nor does an MCP
 * key, an API key or a session token. Framework-free, so JMAP and route handlers share it.
 *
 * The answer has `app` set and `mailboxIds` null: the app reaches every mailbox its user can read right now, like a
 * session, and what it may do there is its `app.scopes`. Reads go to the primary database, so a revoked grant or a
 * disabled user stops working at once even with read replicas.
 */
export async function authenticateAppToken(
	env: CloudflareEnv,
	request: Request,
	token: string | null = bearerAppToken(request),
): Promise<ApiAuthResult | null> {
	if (!token) return null;
	const primary = { ...env, DB: primaryDatabase(env.DB) };
	const keyId = await grantOfAccessToken(primary, token, appResourceUrl(oauthIssuer(env.APP_URL, request.url)));
	if (!keyId) return null;
	const db = getDb(primary);
	const [grant] = await db
		.select()
		.from(apiKeys)
		.where(and(eq(apiKeys.id, keyId), eq(apiKeys.kind, "oauth")))
		.limit(1);
	if (!grant) return null;
	const scopes = parseScopes(grant.scopes);
	if (!isAppScopeSet(scopes)) return null;
	const [user] = await db.select().from(users).where(eq(users.id, grant.userId)).limit(1);
	if (!user || user.disabled) return null;
	const stale = new Date(Date.now() - LAST_USED_WRITE_INTERVAL_MS);
	await db
		.update(apiKeys)
		.set({ lastUsedAt: new Date() })
		.where(and(eq(apiKeys.id, grant.id), or(isNull(apiKeys.lastUsedAt), lt(apiKeys.lastUsedAt, stale))));
	return {
		userId: user.id,
		email: user.email,
		scopes,
		mailboxIds: null,
		user,
		app: { keyId: grant.id, scopes: scopes as AppOAuthScope[] },
	};
}
