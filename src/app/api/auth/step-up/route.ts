import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { verifyPassword } from "@/lib/auth/password";
import { finishPasskeyStepUp } from "@/lib/auth/passkeys";
import { passkeyFailure, tooManyAttempts, withPasskeys } from "@/lib/auth/passkey-http";
import { allowLoginAttempt, allowPasskeyAttempt } from "@/lib/auth/rate-limit";
import { verifyReauthentication } from "@/lib/auth/reauth";
import { clearSecondFactorAttempt, reserveSecondFactorAttempt } from "@/lib/auth/second-factor-attempts";
import { getSessionTokenFromRequestHeaders } from "@/lib/auth/session";
import { grantStepUp } from "@/lib/auth/step-up";
import { readJsonBody } from "@/lib/http/request";
import { RequestBodyTooLargeError } from "@/lib/http/errors";
import { stepUpProofSchema } from "@/lib/validators";

/**
 * Proves the signed-in person is the account holder before a sensitive change: the password, a code from the
 * authenticator app or a passkey (options from `/api/auth/step-up/passkey`). The proof is good for this session for
 * ten minutes (`src/lib/auth/step-up.ts`). Recovery codes are not accepted, so this never uses one up.
 */
export async function POST(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
	let body: unknown;
	try {
		body = await readJsonBody(request, 64 * 1024);
	} catch (error) {
		const status = error instanceof RequestBodyTooLargeError ? 413 : 400;
		return NextResponse.json({ error: "Invalid request" }, { status });
	}
	const parsed = stepUpProofSchema.safeParse(body);
	if (!parsed.success) return NextResponse.json({ error: "Enter your password" }, { status: 400 });
	const proof = parsed.data;
	const user = auth.user;

	if ("credential" in proof) {
		if (!(await allowPasskeyAttempt(env, request))) return tooManyAttempts();
		const sessionToken = getSessionTokenFromRequestHeaders(request);
		if (!sessionToken) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
		return withPasskeys(async () => {
			const result = await finishPasskeyStepUp(env, request, user.id, sessionToken, proof.ceremonyId, proof.credential);
			if (!result.ok) return passkeyFailure(result);
			return grantStepUp(env, request, user.id, "passkey");
		});
	}

	if (!(await allowLoginAttempt(env, request))) return tooManyAttempts();
	if ("password" in proof) {
		if (!verifyPassword(proof.password, user.passwordHash))
			return NextResponse.json({ error: "Password is incorrect" }, { status: 400 });
		return grantStepUp(env, request, user.id, "password");
	}
	if (!user.totpEnabled) return NextResponse.json({ error: "Two-factor authentication is off" }, { status: 400 });
	// Wrong codes count against the account as at sign-in, whatever address they come from.
	const attempt = await reserveSecondFactorAttempt(env, user.id, request);
	if (!attempt) return tooManyAttempts();
	if (!(await verifyReauthentication(env, user, { code: proof.code })))
		return NextResponse.json({ error: "That code did not match" }, { status: 400 });
	await clearSecondFactorAttempt(env, attempt);
	return grantStepUp(env, request, user.id, "totp");
}
