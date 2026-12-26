import { NextResponse } from "next/server";
import { requireSessionAdmin, requireSessionOrAppUser, requireSessionUser } from "@/lib/api/auth";
import type { ApiAuthResult } from "@/lib/api/key-auth-types";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import type { SessionUser } from "@/lib/auth/types";
import { getEnv } from "@/lib/cloudflare";
import { OUT_OF_REACH_HEADERS } from "@/lib/storage/out-of-reach";
import { answerDrive } from "./errors";
import type { DriveAnswer } from "./types";

type DriveApp = NonNullable<ApiAuthResult["app"]>;

type DriveAuth =
	| { env: CloudflareEnv; user: SessionUser; app: DriveApp | null; error: null }
	| { env: CloudflareEnv; user: null; app: null; error: Response };

/** What a Drive route lets a native app do with its token (`requireSessionOrAppUser`); without one, sessions only. */
export type DriveAppScope = "drive:read" | "drive:write";

const isMutation = (request: Request) => request.method !== "GET" && request.method !== "HEAD";

/**
 * The caller of a Drive route: 401 without a session, 403 for a cross-site mutation and, with `admin`,
 * 403 for anyone but an admin. With `scope` a native app's token holding that scope is let in too (and answered
 * 401 or 403 with the app resource's challenge otherwise); a route without one stays session-only. A bearer token
 * never needs the origin check, a cookie session always does. Routes wrap it in the module guard's `checkAuth`,
 * which answers 404 when the user is restricted from Drive.
 */
export async function requireDriveUser(
	request: Request,
	options: { admin?: boolean; scope?: DriveAppScope } = {},
): Promise<DriveAuth> {
	const env = getEnv();
	const auth = await driveCaller(env, request, options);
	if (auth.error) return { env, user: null, app: null, error: auth.error };
	if (isMutation(request) && !hasValidSessionMutationOrigin(request))
		return { env, user: null, app: null, error: NextResponse.json({ error: "Invalid origin" }, { status: 403 }) };
	return { env, user: auth.user, app: auth.app, error: null };
}

async function driveCaller(
	env: CloudflareEnv,
	request: Request,
	options: { admin?: boolean; scope?: DriveAppScope },
): Promise<{ user: SessionUser; app: DriveApp | null; error: null } | { user: null; error: Response }> {
	if (options.admin) {
		const auth = await requireSessionAdmin(env, request);
		return auth.error ? auth : { user: auth.user, app: null, error: null };
	}
	if (options.scope) return requireSessionOrAppUser(env, request, options.scope);
	const auth = await requireSessionUser(env, request);
	return auth.error ? auth : { user: auth.user, app: null, error: null };
}

const respond = ({ status, body }: DriveAnswer) =>
	NextResponse.json(body, status === 503 ? { status, headers: OUT_OF_REACH_HEADERS } : { status });

/** Runs a Drive operation (see `answerDrive`) and answers with its JSON. */
export async function driveJson(
	env: CloudflareEnv,
	run: () => Promise<DriveAnswer>,
	whenPending?: Record<string, unknown>,
): Promise<Response> {
	return respond(await answerDrive(env, run, whenPending));
}

/** The request's JSON body; anything unreadable is null, which every Drive parser refuses with 400. */
export async function readJson(request: Request): Promise<unknown> {
	return request.json().catch(() => null);
}

/** Where links point: APP_URL when it is set, so links made behind a proxy still open from outside. */
export function appOrigin(env: CloudflareEnv, request: Request): string {
	const configured = env.APP_URL?.trim();
	if (configured) {
		try {
			return new URL(configured).origin;
		} catch {
			// An unusable APP_URL falls back to the request's own origin.
		}
	}
	return new URL(request.url).origin;
}
