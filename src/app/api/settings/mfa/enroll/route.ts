import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { checkReauthentication } from "@/lib/auth/passkey-http";
import { beginMfaEnrollment } from "@/lib/auth/mfa";

/** Re-checks who it is (a fresh step-up proof or the password), then returns a new secret with its QR code. */
export async function POST(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	// A fresh step-up proof of this session, or the password (or a code) in the body.
	const reauthError = await checkReauthentication(env, request, auth.user);
	if (reauthError) return reauthError;
	if (auth.user.totpEnabled) {
		return NextResponse.json({ error: "Two-factor authentication is already on" }, { status: 400 });
	}
	return NextResponse.json(await beginMfaEnrollment(env, auth.user), { headers: { "Cache-Control": "no-store" } });
}
