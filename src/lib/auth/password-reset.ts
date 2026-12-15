import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { passwordResetTokens, sessions, users } from "@/db/schema";
import { passkeys } from "@/db/schema/passkeys";
import { isNoSuchTableError } from "@/lib/modules/state-utils";
import { newId } from "@/lib/ids";
import { hashPassword } from "@/lib/auth/password";
import { hashSessionToken, revokeApiCredentials, revokeResetLinks } from "@/lib/auth/session";
import { getBranding } from "@/lib/branding/service";
import { sendSystemEmail } from "@/lib/email/system-mail";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { escapeHtml } from "@/lib/auth/password-reset-utils";

const TOKEN_MINUTES = 30;
/** One reset mail per account in this window, so the public form cannot be used to flood a recovery address. */
const RESET_REQUEST_COOLDOWN_MS = 60 * 1000;

/**
 * Mail a reset link to the account's recovery address. Silent about whether
 * the account exists or has one: the caller always answers the same way, so
 * the form cannot be used to probe for addresses.
 */
export async function requestPasswordReset(env: CloudflareEnv, email: string, origin: string): Promise<void> {
	const db = getDb(env);
	const [user] = await db.select().from(users).where(eq(users.email, email.trim().toLowerCase())).limit(1);
	if (!user || user.disabled || !user.resetEmail) return;

	const [recent] = await db
		.select({ id: passwordResetTokens.id })
		.from(passwordResetTokens)
		.where(
			and(
				eq(passwordResetTokens.userId, user.id),
				gt(passwordResetTokens.createdAt, new Date(Date.now() - RESET_REQUEST_COOLDOWN_MS)),
			),
		)
		.limit(1);
	if (recent) return;

	const token = newId("prt");
	await db.insert(passwordResetTokens).values({
		id: newId(),
		userId: user.id,
		tokenHash: await hashSessionToken(token),
		expiresAt: new Date(Date.now() + TOKEN_MINUTES * 60 * 1000),
	});

	const link = `${origin}/reset-password?token=${encodeURIComponent(token)}`;
	const { appName } = await getBranding(env);
	const sent = await sendSystemEmail(env, {
		to: user.resetEmail,
		subject: `Reset your ${appName} password`,
		text: [
			`Someone asked to reset the password for ${user.email} on ${appName}.`,
			"",
			`Open this link within ${TOKEN_MINUTES} minutes to choose a new password:`,
			link,
			"",
			"If that was not you, you can ignore this message; the password stays as it is.",
		].join("\n"),
		html: `<p>Someone asked to reset the password for <b>${escapeHtml(user.email)}</b> on ${escapeHtml(appName)}.</p><p>Open this link within ${TOKEN_MINUTES} minutes to choose a new password:</p><p><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p><p>If that was not you, you can ignore this message; the password stays as it is.</p>`,
	});
	if (!sent) console.warn("Password reset requested but no domain can send mail; link not delivered");
}

/** Redeem a link: sets the password, burns the token, and signs the user out everywhere. */
export async function completePasswordReset(
	env: CloudflareEnv,
	token: string,
	newPassword: string,
	request: Request,
): Promise<{ ok: true } | { ok: false; error: string }> {
	const db = getDb(env);
	const [row] = await db
		.select({ id: passwordResetTokens.id, userId: passwordResetTokens.userId })
		.from(passwordResetTokens)
		.where(
			and(
				eq(passwordResetTokens.tokenHash, await hashSessionToken(token)),
				gt(passwordResetTokens.expiresAt, new Date()),
				isNull(passwordResetTokens.usedAt),
			),
		)
		.limit(1);
	if (!row) return { ok: false, error: "This reset link is invalid or has expired. Request a new one." };

	const redeemed = await redeemResetLink(env, row, hashPassword(newPassword));
	if (!redeemed) return { ok: false, error: "This reset link is invalid or has expired. Request a new one." };
	const { passkeysRemoved } = redeemed;
	await createAuditLog(env, {
		actorUserId: row.userId,
		targetUserId: row.userId,
		action: "auth.password_reset",
		metadata: { ipAddress: request.headers.get("cf-connecting-ip") ?? "unknown", passkeysRemoved },
	});
	return { ok: true };
}

/**
 * One batch, so either all of it happens or none does: claim the link (only while it is unused, by replacing its hash
 * with a value unique to this redemption), then set the password, end every session and delete every passkey, each
 * only if this batch made that claim, and end every API key, calendar subscription link and other unused reset link
 * the same way. A second redemption racing this one claims nothing and changes nothing.
 * Someone who once had the password could have added a passkey; after a reset only the new password opens the
 * account until the owner adds their passkeys again. Before migration 0112 the batch runs without the passkeys.
 */
async function redeemResetLink(
	env: CloudflareEnv,
	row: { id: string; userId: string },
	passwordHash: string,
): Promise<{ passkeysRemoved: number } | null> {
	const db = getDb(env);
	const claim = `redeemed:${newId()}`;
	const claimed = sql`exists (select 1 from ${passwordResetTokens} where ${passwordResetTokens.id} = ${row.id} and ${passwordResetTokens.tokenHash} = ${claim})`;
	const core = [
		db
			.update(passwordResetTokens)
			.set({ usedAt: new Date(), tokenHash: claim })
			.where(
				and(
					eq(passwordResetTokens.id, row.id),
					isNull(passwordResetTokens.usedAt),
					gt(passwordResetTokens.expiresAt, new Date()),
				),
			)
			.returning({ id: passwordResetTokens.id }),
		db
			.update(users)
			.set({ passwordHash })
			.where(and(eq(users.id, row.userId), claimed)),
		db.delete(sessions).where(and(eq(sessions.userId, row.userId), claimed)),
		revokeApiCredentials(db, row.userId, claimed),
		revokeResetLinks(db, row.userId, claimed),
	] as const;
	try {
		const [won, , , , , removed] = await db.batch([
			...core,
			db
				.delete(passkeys)
				.where(and(eq(passkeys.userId, row.userId), claimed))
				.returning({ id: passkeys.id }),
		]);
		return won.length ? { passkeysRemoved: removed.length } : null;
	} catch (error) {
		if (!isNoSuchTableError(error)) throw error;
		const [won] = await db.batch([...core]);
		return won.length ? { passkeysRemoved: 0 } : null;
	}
}
