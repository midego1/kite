import { hashSessionToken } from "@/lib/auth/session";
import { primaryDatabase } from "@/lib/d1-session-utils";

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
export async function liveSessionKeys(env: Pick<CloudflareEnv, "DB">, userId: string): Promise<Set<string>> {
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
