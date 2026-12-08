import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { readJsonBody } from "@/lib/http/request";
import { verifyPassword } from "@/lib/auth/password";
import { disableMfa, verifySecondFactor } from "@/lib/auth/mfa";
import { getSessionTokenFromRequestHeaders } from "@/lib/auth/session";
import { mfaDisableSchema } from "@/lib/validators";

/**
 * Turning MFA off needs both factors, so a stolen session alone cannot do it. It ends every other session and every
 * API key, like a password change.
 */
export async function POST(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	const parsed = mfaDisableSchema.safeParse(await readJsonBody(request, 16 * 1024).catch(() => null));
	if (!parsed.success) return NextResponse.json({ error: "Enter your password and a code" }, { status: 400 });
	if (!verifyPassword(parsed.data.password, auth.user.passwordHash)) {
		return NextResponse.json({ error: "Password is incorrect" }, { status: 400 });
	}
	if (!(await verifySecondFactor(env, auth.user, parsed.data.code))) {
		return NextResponse.json({ error: "That code did not match" }, { status: 400 });
	}
	const revoked = await disableMfa(env, auth.user.id, getSessionTokenFromRequestHeaders(request));
	return NextResponse.json({ ok: true, revoked });
}
