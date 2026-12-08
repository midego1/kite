import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { beginPasskeyStepUp } from "@/lib/auth/passkeys";
import { noStoreJson, passkeyFailure, tooManyAttempts, withPasskeys } from "@/lib/auth/passkey-http";
import { allowPasskeyAttempt } from "@/lib/auth/rate-limit";
import { getSessionTokenFromRequestHeaders } from "@/lib/auth/session";

/** Options for `navigator.credentials.get()` to prove it is you with one of your passkeys (see `../route.ts`). */
export async function POST(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
	if (!(await allowPasskeyAttempt(env, request))) return tooManyAttempts();
	const sessionToken = getSessionTokenFromRequestHeaders(request);
	if (!sessionToken) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	return withPasskeys(async () => {
		const result = await beginPasskeyStepUp(env, request, auth.user.id, sessionToken);
		if (!result.ok) return passkeyFailure(result);
		return noStoreJson(result.value);
	});
}
