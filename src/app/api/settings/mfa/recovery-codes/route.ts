import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { checkReauthentication } from "@/lib/auth/passkey-http";
import { issueRecoveryCodes } from "@/lib/auth/recovery-codes";

/** Replace the recovery codes; the old ones stop working immediately. */
export async function POST(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	// A fresh step-up proof of this session, or the password (or a code) in the body.
	const reauthError = await checkReauthentication(env, request, auth.user);
	if (reauthError) return reauthError;
	if (!auth.user.totpEnabled) {
		return NextResponse.json({ error: "Two-factor authentication is off" }, { status: 400 });
	}
	return NextResponse.json(
		{ recoveryCodes: await issueRecoveryCodes(env, auth.user.id) },
		{ headers: { "Cache-Control": "no-store" } },
	);
}
