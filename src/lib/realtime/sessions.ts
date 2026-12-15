import { apiKeyStillGrants } from "@/lib/api/key-auth";
import { hashSessionToken } from "@/lib/auth/session";
import { primaryDatabase } from "@/lib/d1-session-utils";
import { credentialId, type RealtimeCredential } from "./hub-utils";

/**
 * A realtime socket is bound to the session that opened it, by the session's token hash (what `sessions` stores;
 * never the token itself). The hub checks the binding before it sends anything, so a socket stops receiving once
 * its session is signed out or expires, or its account is disabled or deleted (adapted from Mailflare 19b8b198,
 * GHSA-cjvr-ggfh-vgm5).
 */
export function realtimeSessionKey(token: string): Promise<string> {
	return hashSessionToken(token);
}

/**
 * The session keys of `userId` that may still hold a socket: unexpired sessions of an account that is not disabled.
 * Read from the primary, so a sign-out on another device or an admin's disable is seen at once.
 */
async function liveSessionKeys(env: Pick<CloudflareEnv, "DB">, userId: string): Promise<Set<string>> {
	const result = await primaryDatabase(env.DB)
		.prepare(
			`SELECT s.token_hash AS key
			FROM sessions s
			JOIN users u ON u.id = s.user_id
			WHERE s.user_id = ? AND s.expires_at > ? AND u.disabled = 0`,
		)
		.bind(userId, Math.floor(Date.now() / 1000))
		.all<{ key: string }>();
	return new Set(result.results.map((row) => row.key));
}

/**
 * Whether a native app's access token (by its hash) is still live for `userId`: unexpired, its grant not revoked (a
 * revoked grant deletes its tokens), the user not disabled: what the app token check made when the socket opened,
 * without the token itself. Before migration 0106 there are no app tokens, so none is live.
 */
async function appTokenLive(env: Pick<CloudflareEnv, "DB">, userId: string, tokenHash: string): Promise<boolean> {
	try {
		const row = await primaryDatabase(env.DB)
			.prepare(
				`SELECT 1 AS live
				FROM mcp_oauth_tokens t
				JOIN mcp_oauth_grants g ON g.key_id = t.key_id
				JOIN api_keys k ON k.id = t.key_id AND k.kind = 'oauth'
				JOIN users u ON u.id = g.user_id
				WHERE t.token_hash = ? AND t.kind = 'access' AND t.expires_at >= ? AND g.user_id = ? AND u.disabled = 0`,
			)
			.bind(tokenHash, Math.floor(Date.now() / 1000), userId)
			.first<{ live: number }>();
		return !!row;
	} catch (error) {
		if (/no such table/i.test(String(error))) return false;
		throw error;
	}
}

/**
 * The credentials among `credentials` that may still hold a socket of `userId` (as `credentialId`s): a live browser
 * session, a live app token, or an API key or app password that still has the `jmap` scope, of an account that is not
 * disabled. Each kind is read only when a socket of that kind is open, from the primary.
 */
export async function liveCredentials(
	env: CloudflareEnv,
	userId: string,
	credentials: readonly Pick<RealtimeCredential, "kind" | "key">[],
): Promise<Set<string>> {
	const live = new Set<string>();
	const distinct = [...new Map(credentials.map((credential) => [credentialId(credential), credential])).values()];
	if (distinct.some((credential) => credential.kind === "session")) {
		for (const key of await liveSessionKeys(env, userId)) live.add(credentialId({ kind: "session", key }));
	}
	for (const credential of distinct) {
		if (credential.kind === "session") continue;
		const holds =
			credential.kind === "app"
				? await appTokenLive(env, userId, credential.key)
				: await apiKeyStillGrants(env, credential.key, "jmap");
		if (holds) live.add(credentialId(credential));
	}
	return live;
}

/** Splits sockets into those whose session is still live and the rest, which the caller closes. */
export function partitionBySession<T>(
	sockets: readonly T[],
	keyOf: (socket: T) => string | null | undefined,
	live: ReadonlySet<string>,
): { live: T[]; ended: T[] } {
	const result = { live: [] as T[], ended: [] as T[] };
	for (const socket of sockets) {
		const key = keyOf(socket);
		(key && live.has(key) ? result.live : result.ended).push(socket);
	}
	return result;
}
