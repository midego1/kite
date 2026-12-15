import { NextResponse } from "next/server";
import { authenticateApiRequest, hasScope } from "@/lib/api/key-auth";
import { requireSessionOrAppUser } from "@/lib/api/auth";
import type { CalendarAuthorization, CalendarPrincipal } from "./api-auth-types";

/**
 * The caller of a Calendar route: an API key or app password (`Bearer ep_…`, `Basic`) holding `scope`, else a session
 * or a native app's token holding the same scope (`requireSessionOrAppUser`, which alone reads app tokens).
 */
export async function authorizeCalendarRequest(
	env: CloudflareEnv,
	request: Request,
	scope: "calendar:read" | "calendar:write",
): Promise<CalendarAuthorization> {
	const authorization = request.headers.get("Authorization") ?? "";
	if (authorization.startsWith("Bearer ep_") || authorization.startsWith("Basic ")) {
		const key = await authenticateApiRequest(env, request);
		if (!key)
			return {
				user: null,
				key: null,
				app: null,
				error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
			};
		if (!hasScope(key.scopes, scope))
			return {
				user: null,
				key: null,
				app: null,
				error: NextResponse.json({ error: "Permission denied" }, { status: 403 }),
			};
		return { user: key.user, key, app: null, error: null };
	}
	const auth = await requireSessionOrAppUser(env, request, scope);
	if (auth.error) return { user: null, key: null, app: null, error: auth.error };
	return { user: auth.user, key: null, app: auth.app, error: null };
}

/**
 * Whether the caller may mail invitations from `mailboxId`: a session may (the route still checks the mailbox), an
 * app token needs `mail:send` (it covers every mailbox its user can open), and an API key needs `send` and the mailbox.
 */
export function calendarKeyCanSendInvitations(
	{ key, app }: CalendarPrincipal,
	mailboxId: string | null | undefined,
): boolean {
	if (app) return !!mailboxId && app.scopes.includes("mail:send");
	return (
		!key ||
		(!!mailboxId && hasScope(key.scopes, "send") && (key.mailboxIds === null || key.mailboxIds.includes(mailboxId)))
	);
}
