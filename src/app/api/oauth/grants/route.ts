import { NextResponse } from "next/server";
import { requireSessionUser } from "@/lib/api/auth";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { getEnv } from "@/lib/cloudflare";
import { createLogger } from "@/lib/logger.mjs";
import { revokeGrant } from "@/lib/mcp/oauth/audit";
import { isMcpOAuthPending, listGrants, ownsGrant } from "@/lib/mcp/oauth/store";
import { redirectUriHost, resourceKindOf } from "@/lib/mcp/oauth/utils";

const log = createLogger("mcp.oauth");

/**
 * The apps the signed-in user connected with OAuth: the MCP apps, or with `?kind=app` the native apps signed in to
 * Kite (Settings → Apps and devices). Empty, with `migrationPending`, before migration 0106.
 */
export async function GET(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	const kind = new URL(request.url).searchParams.get("kind") === "app" ? "app" : "mcp";
	try {
		const grants = (await listGrants(env, user.id)).filter((grant) => resourceKindOf(grant.resource) === kind);
		return NextResponse.json({
			apps: grants.map(({ redirectUri, createdAt, lastUsedAt, resource: _resource, ...grant }) => ({
				...grant,
				redirectHost: redirectUriHost(redirectUri),
				createdAt: new Date(createdAt * 1000).toISOString(),
				lastUsedAt: lastUsedAt === null ? null : new Date(lastUsedAt * 1000).toISOString(),
			})),
		});
	} catch (cause) {
		if (isMcpOAuthPending(cause)) return NextResponse.json({ apps: [], migrationPending: true });
		throw cause;
	}
}

/** Disconnects one app, MCP or native: its tokens stop working at once and its pending send requests are cancelled. */
export async function DELETE(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	const id = new URL(request.url).searchParams.get("id");
	if (!id) return NextResponse.json({ error: "App required" }, { status: 400 });
	try {
		if (!(await ownsGrant(env, user.id, id))) return NextResponse.json({ error: "App not found" }, { status: 404 });
		await revokeGrant(env, id, "settings", { request });
		log.info("mcp.oauth.grant_revoked", { keyId: id });
		return NextResponse.json({ ok: true });
	} catch (cause) {
		if (isMcpOAuthPending(cause))
			return NextResponse.json(
				{ error: "Apply the pending database update first", code: "MIGRATION_PENDING" },
				{ status: 409 },
			);
		throw cause;
	}
}
