import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { cookies } from "next/headers";
import { getEnv } from "@/lib/cloudflare";
import { ACCOUNTS_COOKIE, rememberLogin } from "@/lib/auth/accounts";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { findUser } from "@/lib/auth/user-lookup";
import { createSession, SESSION_COOKIE } from "@/lib/auth/session";
import { mfaVerifySchema } from "@/lib/validators";
import { allowLoginAttempt } from "@/lib/auth/rate-limit";
import { readJsonBody } from "@/lib/http/request";
import { RequestBodyTooLargeError } from "@/lib/http/errors";
import { recordAuthActivity } from "@/lib/auth/activity";
import { consumeLoginChallenge, getLoginChallengeUserId } from "@/lib/auth/login-challenge";
import { verifySecondFactor } from "@/lib/auth/mfa";
import {
	clearSecondFactorAttempt,
	reserveSecondFactorAttempt,
	SECOND_FACTOR_WINDOW_SECONDS,
} from "@/lib/auth/second-factor-attempts";

/** Second step of a login: trade a challenge plus a TOTP or recovery code for a session. */
export async function POST(request: Request) {
	const env = getEnv();
	let body: unknown;
	try {
		body = await readJsonBody(request, 16 * 1024);
	} catch (error) {
		const status = error instanceof RequestBodyTooLargeError ? 413 : 400;
		return NextResponse.json({ error: "Invalid request" }, { status });
	}
	const parsed = mfaVerifySchema.safeParse(body);
	if (!parsed.success) {
		return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
	}
	// The per-IP login limiter slows guessing; the per-account attempt limit below caps it.
	if (!(await allowLoginAttempt(env, request))) {
		return NextResponse.json(
			{ error: "Too many attempts. Try again shortly." },
			{ status: 429, headers: { "Retry-After": "60" } },
		);
	}

	const userId = await getLoginChallengeUserId(env, parsed.data.challengeToken);
	if (!userId) {
		return NextResponse.json({ error: "This sign-in attempt has expired. Start again." }, { status: 401 });
	}
	const db = getDb(env);
	const user = await findUser(db, eq(users.id, userId));
	if (!user || user.disabled) {
		return NextResponse.json({ error: "Account disabled" }, { status: 403 });
	}
	const attempt = await reserveSecondFactorAttempt(env, user.id, request);
	if (!attempt) {
		return NextResponse.json(
			{ error: "Too many wrong codes. Try again later." },
			{ status: 429, headers: { "Retry-After": String(SECOND_FACTOR_WINDOW_SECONDS) } },
		);
	}
	const method = await verifySecondFactor(env, user, parsed.data.code);
	if (!method) {
		return NextResponse.json({ error: "That code did not match" }, { status: 401 });
	}
	await clearSecondFactorAttempt(env, attempt);

	// Two requests with the same challenge and code would otherwise both get a session.
	if (!(await consumeLoginChallenge(env, parsed.data.challengeToken))) {
		return NextResponse.json({ error: "This sign-in attempt has expired. Start again." }, { status: 401 });
	}
	const token = await createSession(env, user.id);
	await recordAuthActivity(env, { action: "auth.login", userId: user.id, request });
	await recordAuthActivity(env, { action: "auth.mfa_verified", userId: user.id, request });
	const response = NextResponse.json({ ok: true, userId: user.id, redirect: "/inbox", method });
	response.headers.set("Cache-Control", "no-store");
	response.cookies.set(SESSION_COOKIE, token, {
		httpOnly: true,
		secure: process.env.NODE_ENV === "production",
		sameSite: "lax",
		path: "/",
		maxAge: 60 * 60 * 24 * 30,
	});
	const accountsJar = await cookies();
	await rememberLogin(
		env,
		response,
		accountsJar.get(ACCOUNTS_COOKIE)?.value,
		token,
		accountsJar.get(SESSION_COOKIE)?.value,
	);
	return response;
}
