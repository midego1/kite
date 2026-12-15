import { eq } from "drizzle-orm";
import QRCode from "qrcode";
import { getDb } from "@/db";
import { mfaRecoveryCodes, sessions, users } from "@/db/schema";
import { passkeys } from "@/db/schema/passkeys";
import { isNoSuchTableError } from "@/lib/modules/state-utils";
import { getBranding } from "@/lib/branding/service";
import { consumeRecoveryCode, countUnusedRecoveryCodes, issueRecoveryCodes } from "@/lib/auth/recovery-codes";
import { endAccessStatements, revokeApiCredentials, revokedAccess, revokeResetLinks } from "@/lib/auth/session";
import type { RevokedAccess } from "@/lib/auth/step-up-utils";
import { buildOtpauthUrl, generateTotpSecret, matchTotpStep } from "@/lib/auth/totp";
import { claimTotpStep } from "@/lib/auth/totp-steps";
import type { MfaEnrollment, MfaStatus } from "@/lib/auth/mfa-types";

export async function getMfaStatus(
	env: CloudflareEnv,
	user: { id: string; totpEnabled: boolean; totpConfirmedAt: Date | null },
): Promise<MfaStatus> {
	return {
		enabled: user.totpEnabled,
		confirmedAt: user.totpConfirmedAt?.toISOString() ?? null,
		recoveryCodesLeft: user.totpEnabled ? await countUnusedRecoveryCodes(env, user.id) : 0,
	};
}

/**
 * Start enrolment: a fresh secret is stored but not yet trusted. It only
 * becomes the account's second factor once `confirmMfaEnrollment` sees a
 * code generated from it, which proves the authenticator has it.
 */
export async function beginMfaEnrollment(
	env: CloudflareEnv,
	user: { id: string; email: string },
): Promise<MfaEnrollment> {
	const db = getDb(env);
	const secret = generateTotpSecret();
	await db
		.update(users)
		.set({ totpSecret: secret, totpEnabled: false, totpConfirmedAt: null })
		.where(eq(users.id, user.id));
	const { appName } = await getBranding(env);
	const otpauthUrl = buildOtpauthUrl({ issuer: appName, account: user.email, secret });
	const qrSvg = await QRCode.toString(otpauthUrl, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
	return { secret, otpauthUrl, qrSvg };
}

export async function confirmMfaEnrollment(
	env: CloudflareEnv,
	user: { id: string; totpSecret: string | null; totpEnabled: boolean },
	code: string,
	currentSessionToken?: string,
): Promise<{ ok: true; recoveryCodes: string[]; revoked: RevokedAccess } | { ok: false; error: string }> {
	if (!user.totpSecret) return { ok: false, error: "Start enrolment first" };
	if (user.totpEnabled) return { ok: false, error: "Two-factor authentication is already on" };
	const step = await matchTotpStep(user.totpSecret, code);
	if (step === null || !(await claimTotpStep(env, user.id, step)))
		return { ok: false, error: "That code did not match. Check the time on your device and try again." };

	const db = getDb(env);
	// Other sessions and every API key predate the second factor: they end with the change, this session stays.
	const [, ended, keys] = await db.batch([
		db.update(users).set({ totpEnabled: true, totpConfirmedAt: new Date() }).where(eq(users.id, user.id)),
		...(await endAccessStatements(db, user.id, currentSessionToken)),
	]);
	const recoveryCodes = await issueRecoveryCodes(env, user.id);
	return { ok: true, recoveryCodes, revoked: revokedAccess(ended, keys) };
}

/** Turns two-step sign-in off; like turning it on, it ends every other session and every API key. */
export async function disableMfa(
	env: CloudflareEnv,
	userId: string,
	currentSessionToken?: string,
): Promise<RevokedAccess> {
	const db = getDb(env);
	const [, , ended, keys] = await db.batch([
		db.update(users).set({ totpSecret: null, totpEnabled: false, totpConfirmedAt: null }).where(eq(users.id, userId)),
		db.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, userId)),
		...(await endAccessStatements(db, userId, currentSessionToken)),
	]);
	return revokedAccess(ended, keys);
}

/**
 * An admin's reset for someone who lost their devices: signs the account out everywhere, ends every API key,
 * calendar subscription link and unused password reset link, turns TOTP off and deletes the recovery codes and every passkey, in one batch, so either all of it happens or none does. Before migration
 * 0112 there is no passkeys table and the batch runs without it.
 */
export async function resetUserSecondFactors(env: CloudflareEnv, userId: string): Promise<{ passkeysRemoved: number }> {
	const db = getDb(env);
	const core = [
		db.delete(sessions).where(eq(sessions.userId, userId)),
		revokeApiCredentials(db, userId),
		db.update(users).set({ totpSecret: null, totpEnabled: false, totpConfirmedAt: null }).where(eq(users.id, userId)),
		db.delete(mfaRecoveryCodes).where(eq(mfaRecoveryCodes.userId, userId)),
		revokeResetLinks(db, userId),
	] as const;
	try {
		const results = await db.batch([
			...core,
			db.delete(passkeys).where(eq(passkeys.userId, userId)).returning({ id: passkeys.id }),
		]);
		return { passkeysRemoved: results[5].length };
	} catch (error) {
		if (!isNoSuchTableError(error)) throw error;
		await db.batch([...core]);
		return { passkeysRemoved: 0 };
	}
}

/** A login's second step: a TOTP code, or one of the recovery codes as a fallback. */
export async function verifySecondFactor(
	env: CloudflareEnv,
	user: { id: string; totpSecret: string | null; totpEnabled: boolean },
	code: string,
): Promise<"totp" | "recovery" | null> {
	if (!user.totpEnabled || !user.totpSecret) return null;
	// A code is good once, wherever it was used (sign-in, re-authentication), within its 90-second window.
	const step = await matchTotpStep(user.totpSecret, code);
	if (step !== null) return (await claimTotpStep(env, user.id, step)) ? "totp" : null;
	if (await consumeRecoveryCode(env, user.id, code)) return "recovery";
	return null;
}
