import { and, count, eq, gt } from "drizzle-orm";
import { getDb } from "@/db";
import { auditLogs } from "@/db/schema";
import { newId } from "@/lib/ids";
import { getAuthActivityMetadata } from "./activity";

/**
 * Wrong second-factor codes at sign-in are limited per account, across every IP and login challenge, so a known
 * password does not leave the six-digit code to the per-IP login limiter alone (adapted from Mailflare 420142fa,
 * GHSA-866v). Each attempt is written to `audit_logs` before its code is checked, so parallel guesses count too; a
 * correct code removes its own row, and wrong ones stay as the record.
 */
/** @public Test-only: read by tests/second-factor-attempts.test.mjs. */
export const MAX_FAILED_SECOND_FACTOR_ATTEMPTS = 5;
export const SECOND_FACTOR_WINDOW_SECONDS = 15 * 60;
const FAILED_ACTION = "auth.second_factor_failed";

/** An attempt id to clear once the code is right, or null when the account is out of attempts for now. */
export async function reserveSecondFactorAttempt(
	env: CloudflareEnv,
	userId: string,
	request: Request,
): Promise<string | null> {
	const db = getDb(env);
	const id = newId("aud");
	await db.insert(auditLogs).values({
		id,
		targetUserId: userId,
		action: FAILED_ACTION,
		metadata: JSON.stringify(getAuthActivityMetadata(request)),
	});
	const since = new Date(Date.now() - SECOND_FACTOR_WINDOW_SECONDS * 1000);
	const [row] = await db
		.select({ attempts: count() })
		.from(auditLogs)
		.where(
			and(eq(auditLogs.action, FAILED_ACTION), gt(auditLogs.createdAt, since), eq(auditLogs.targetUserId, userId)),
		);
	if ((row?.attempts ?? 0) <= MAX_FAILED_SECOND_FACTOR_ATTEMPTS) return id;
	await clearSecondFactorAttempt(env, id);
	return null;
}

/** A correct code is not a failed attempt. */
export async function clearSecondFactorAttempt(env: CloudflareEnv, attemptId: string): Promise<void> {
	await getDb(env).delete(auditLogs).where(eq(auditLogs.id, attemptId));
}
