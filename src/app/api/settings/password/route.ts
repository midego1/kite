import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { requireSessionUser } from "@/lib/api/auth";
import { getSessionTokenFromRequestHeaders, setPasswordAndEndAccess } from "@/lib/auth/session";
import { hashPassword, verifyPassword } from "@/lib/auth/password";
import { getEnv } from "@/lib/cloudflare";
import { allowLoginAttempt } from "@/lib/auth/rate-limit";
import { tooManyAttempts } from "@/lib/auth/passkey-http";
import { requireStepUp } from "@/lib/auth/step-up";
import type { ChangePasswordInput } from "./types";
import { parseChangePasswordRequest } from "./utils";

export async function PATCH(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	let parsed: ChangePasswordInput;

	try {
		parsed = await parseChangePasswordRequest(request);
	} catch (err) {
		if (err instanceof ZodError) {
			return NextResponse.json({ error: err.flatten() }, { status: 400 });
		}
		return NextResponse.json({ error: "Invalid request" }, { status: 400 });
	}

	// The current password is checked here, so guesses are limited like sign-in attempts.
	if (!(await allowLoginAttempt(env, request))) return tooManyAttempts();
	if (!verifyPassword(parsed.currentPassword, user.passwordHash)) {
		return NextResponse.json({ error: "Current password is incorrect" }, { status: 400 });
	}

	if (verifyPassword(parsed.newPassword, user.passwordHash)) {
		return NextResponse.json({ error: "New password must be different from the current password" }, { status: 400 });
	}

	// With two-step sign-in on, the password alone is not enough: the second factor confirms it too (GHSA-8xf8).
	if (user.totpEnabled) {
		const stepUp = await requireStepUp(env, request, user, { secondFactor: true });
		if (stepUp) return stepUp;
	}

	// In one batch: the new password, every other session signed out (this one stays) and every API key, connected
	// app and calendar link ended. The answer says what ended.
	const revoked = await setPasswordAndEndAccess(
		env,
		user.id,
		hashPassword(parsed.newPassword),
		getSessionTokenFromRequestHeaders(request),
	);

	return NextResponse.json({ ok: true, revoked });
}
