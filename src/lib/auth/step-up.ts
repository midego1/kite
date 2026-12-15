import { count, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { auditLogs } from "@/db/schema";
import { passkeys } from "@/db/schema/passkeys";
import { primaryDatabase } from "@/lib/d1-session-utils";
import { newId } from "@/lib/ids";
import { isNoSuchTableError } from "@/lib/modules/state-utils";
import { bytesToBase64Url } from "@/lib/auth/webauthn/base64url-utils";
import { getAuthActivityMetadata } from "./activity";
import { getSessionTokenFromRequestHeaders, hashSessionToken } from "./session";
import {
	isStepUpMethod,
	parseStepUpCookie,
	proofSatisfies,
	STEP_UP_ACTION,
	STEP_UP_COOKIE,
	STEP_UP_REQUIRED,
	STEP_UP_WINDOW_MS,
	stepUpChallenge,
	stepUpIsFresh,
	type StepUpMethod,
	type StepUpRequiredBody,
} from "./step-up-utils";

/**
 * The server half of step-up proof (see `step-up-utils.ts`). A proof is an `audit_logs` row (`auth.step_up`) holding
 * the method, the SHA-256 of the session that made it and the SHA-256 of a random secret; the browser keeps
 * `<row id>.<secret>` in an httpOnly cookie. A proof counts only for that session, that user and
 * `STEP_UP_WINDOW_MS`, so a stolen session cookie alone never makes one, and signing out ends it. No migration: the
 * audit table and its primary key are all it needs.
 */

type StepUpUser = { id: string; totpEnabled: boolean };

function readCookie(request: Request, name: string): string | undefined {
	const cookie = request.headers.get("Cookie") ?? "";
	const match = cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
	return match ? decodeURIComponent(match[1]) : undefined;
}

/** Records a proof the request just made and returns the response that sets its cookie. */
export async function grantStepUp(
	env: CloudflareEnv,
	request: Request,
	userId: string,
	method: StepUpMethod,
): Promise<NextResponse> {
	const sessionToken = getSessionTokenFromRequestHeaders(request);
	if (!sessionToken) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	const id = newId("aud");
	const secret = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
	await getDb(env)
		.insert(auditLogs)
		.values({
			id,
			actorUserId: userId,
			targetUserId: userId,
			action: STEP_UP_ACTION,
			metadata: JSON.stringify({
				...getAuthActivityMetadata(request),
				method,
				session: await hashSessionToken(sessionToken),
				proof: await hashSessionToken(secret),
			}),
		});
	const expiresAt = new Date(Date.now() + STEP_UP_WINDOW_MS);
	const response = NextResponse.json(
		{ ok: true, method, expiresAt: expiresAt.toISOString() },
		{ headers: { "Cache-Control": "no-store" } },
	);
	response.cookies.set(STEP_UP_COOKIE, `${id}.${secret}`, {
		httpOnly: true,
		secure: process.env.NODE_ENV === "production",
		sameSite: "strict",
		path: "/api",
		maxAge: Math.floor(STEP_UP_WINDOW_MS / 1000),
	});
	return response;
}

/** The method of this session's fresh proof, or null when it has none. */
export async function currentStepUp(
	env: CloudflareEnv,
	request: Request,
	userId: string,
): Promise<StepUpMethod | null> {
	const cookie = parseStepUpCookie(readCookie(request, STEP_UP_COOKIE));
	const sessionToken = getSessionTokenFromRequestHeaders(request);
	if (!cookie || !sessionToken) return null;
	// The primary, like the session itself: a replica may not have the proof made a moment ago.
	const [row] = await getDb({ DB: primaryDatabase(env.DB) })
		.select({
			actorUserId: auditLogs.actorUserId,
			action: auditLogs.action,
			metadata: auditLogs.metadata,
			createdAt: auditLogs.createdAt,
		})
		.from(auditLogs)
		.where(eq(auditLogs.id, cookie.id))
		.limit(1);
	if (!row || row.action !== STEP_UP_ACTION || row.actorUserId !== userId) return null;
	if (!stepUpIsFresh(row.createdAt, Date.now())) return null;
	let metadata: { method?: unknown; session?: unknown; proof?: unknown };
	try {
		metadata = JSON.parse(row.metadata ?? "{}") as typeof metadata;
	} catch {
		return null;
	}
	if (metadata.session !== (await hashSessionToken(sessionToken))) return null;
	if (metadata.proof !== (await hashSessionToken(cookie.secret))) return null;
	return isStepUpMethod(metadata.method) ? metadata.method : null;
}

async function hasPasskeys(env: CloudflareEnv, userId: string): Promise<boolean> {
	try {
		const [row] = await getDb(env).select({ total: count() }).from(passkeys).where(eq(passkeys.userId, userId));
		return (row?.total ?? 0) > 0;
	} catch (error) {
		if (isNoSuchTableError(error)) return false;
		throw error;
	}
}

/** The 403 that makes `authFetch` open the confirmation dialog and retry. */
export async function stepUpRequired(
	env: CloudflareEnv,
	user: StepUpUser,
	secondFactor = false,
): Promise<NextResponse> {
	const body: StepUpRequiredBody = {
		error: secondFactor
			? "Confirm it is you with your authenticator app or a passkey to continue."
			: "Confirm it is you to continue.",
		code: STEP_UP_REQUIRED,
		stepUp: stepUpChallenge(
			{ totpEnabled: user.totpEnabled, hasPasskeys: await hasPasskeys(env, user.id) },
			secondFactor,
		),
	};
	return NextResponse.json(body, { status: 403, headers: { "Cache-Control": "no-store" } });
}

/**
 * Null when this session proved itself within the window (with a second factor when `secondFactor` is set), else the
 * response to send instead.
 */
export async function requireStepUp(
	env: CloudflareEnv,
	request: Request,
	user: StepUpUser,
	options: { secondFactor?: boolean } = {},
): Promise<Response | null> {
	const secondFactor = options.secondFactor ?? false;
	const method = await currentStepUp(env, request, user.id);
	if (method && proofSatisfies(method, secondFactor)) return null;
	return stepUpRequired(env, user, secondFactor);
}
