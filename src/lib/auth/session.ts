import { and, eq, gt, ne, type SQL } from "drizzle-orm";
import { newId } from "@/lib/ids";
import { getDb } from "@/db";
import { primaryDatabase } from "@/lib/d1-session-utils";
import { apiKeys, sessions, users } from "@/db/schema";
import { findUserBySession } from "./user-lookup";

export const SESSION_COOKIE = "ep_session";
const SESSION_DAYS = 30;

export function generateSessionToken(): string {
	return newId("sess");
}

export async function hashSessionToken(token: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
	return Array.from(new Uint8Array(digest))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
}

export async function createSession(env: CloudflareEnv, userId: string): Promise<string> {
	const db = getDb(env);
	const token = generateSessionToken();
	const tokenHash = await hashSessionToken(token);
	const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000);

	await db.insert(sessions).values({
		id: newId(),
		userId,
		tokenHash,
		expiresAt,
	});

	return token;
}

export async function getUserFromSession(
	env: CloudflareEnv,
	token: string | undefined,
): Promise<typeof users.$inferSelect | null> {
	if (!token) return null;
	// Always the primary: a read replica could still accept a session another device just revoked, or an account
	// an admin just disabled; no bookmark of this browser covers those writes.
	// One query, so authentication costs one round trip to the primary instead of two in a row.
	const db = getDb({ DB: primaryDatabase(env.DB) });
	const tokenHash = await hashSessionToken(token);
	const user = await findUserBySession(
		db,
		eq(sessions.userId, users.id),
		and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, new Date())),
	);
	return user ?? null;
}

export async function deleteSession(env: CloudflareEnv, token: string): Promise<void> {
	const db = getDb(env);
	const tokenHash = await hashSessionToken(token);
	await db.delete(sessions).where(eq(sessions.tokenHash, tokenHash));
}

/**
 * Sign the user out everywhere, optionally keeping the session that made the
 * request. Used after a password change or reset and when MFA is switched on.
 */
export async function deleteUserSessions(env: CloudflareEnv, userId: string, keepToken?: string): Promise<void> {
	const db = getDb(env);
	if (keepToken) {
		const keepHash = await hashSessionToken(keepToken);
		await db.delete(sessions).where(and(eq(sessions.userId, userId), ne(sessions.tokenHash, keepHash)));
		return;
	}
	await db.delete(sessions).where(eq(sessions.userId, userId));
}

/**
 * Deletes the user's calendar subscription links (`api_keys` of kind `calendar_feed`): credentials that outlive a
 * session but must not outlive a password change, a password reset or an admin's sign-in reset. A statement, so a
 * caller can add it to the batch that ends the sessions; `condition` narrows it the same way that batch does.
 */
export function revokeSubscriptionLinks(db: ReturnType<typeof getDb>, userId: string, condition?: SQL) {
	return db.delete(apiKeys).where(and(eq(apiKeys.userId, userId), eq(apiKeys.kind, "calendar_feed"), condition));
}

/**
 * The statements that end access after a new password: every session except `keepToken` (the one that made the
 * change) and every subscription link. Callers put them in the batch that sets the password, so a failure leaves
 * the old password, the sessions and the links as they were.
 */
export async function endAccessStatements(db: ReturnType<typeof getDb>, userId: string, keepToken?: string) {
	const ended = keepToken
		? and(eq(sessions.userId, userId), ne(sessions.tokenHash, await hashSessionToken(keepToken)))
		: eq(sessions.userId, userId);
	return [db.delete(sessions).where(ended), revokeSubscriptionLinks(db, userId)] as const;
}

/** Sets a new password hash and ends access (see endAccessStatements) in one batch. */
export async function setPasswordAndEndAccess(
	env: CloudflareEnv,
	userId: string,
	passwordHash: string,
	keepToken?: string,
): Promise<void> {
	const db = getDb(env);
	await db.batch([
		db.update(users).set({ passwordHash }).where(eq(users.id, userId)),
		...(await endAccessStatements(db, userId, keepToken)),
	]);
}

/** The session token a request carries, from the Bearer header or the cookie. */
export function getSessionTokenFromRequestHeaders(request: Request): string | undefined {
	const authorization = request.headers.get("Authorization");
	if (authorization?.startsWith("Bearer ")) return authorization.slice(7).trim() || undefined;
	const cookie = request.headers.get("Cookie") ?? "";
	const match = cookie.match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`));
	return match ? decodeURIComponent(match[1]) : undefined;
}
