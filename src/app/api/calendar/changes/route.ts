import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { authorizeCalendarRequest } from "@/lib/calendar/api-auth";
import { readCalendarChanges } from "@/lib/calendar/changes";
import { parseCalendarState } from "@/lib/calendar/changes-utils";
import { withModule } from "@/lib/modules/route-guard";

/**
 * The user's calendar changes since a state (B9 of the macOS plan): `{ state, changed, removed, hasMore }`. Without
 * `since` it answers the current state only. A state from before a restore or older than the log answers 410
 * `cannotCalculateChanges`, and the app fetches its window again.
 */
export const GET = withModule("calendar", async (request, { checkAuth }) => {
	const env = getEnv();
	const { user, error } = await checkAuth(authorizeCalendarRequest(env, request, "calendar:read"));
	if (error) return error;
	const value = new URL(request.url).searchParams.get("since");
	const since = value === null ? null : parseCalendarState(value);
	if (value !== null && !since)
		return NextResponse.json({ error: "Invalid state", code: "INVALID_STATE" }, { status: 400 });
	const changes = await readCalendarChanges(env, user.id, since);
	if (!changes.ok && changes.reason === "migration_pending")
		return NextResponse.json(
			{ error: "The calendar change log needs a database update", code: "MIGRATION_PENDING", migrationPending: true },
			{ status: 409 },
		);
	if (!changes.ok)
		return NextResponse.json(
			{ error: "Changes since this state are no longer available", code: "cannotCalculateChanges" },
			{ status: 410 },
		);
	const { state, changed, removed, hasMore } = changes;
	return NextResponse.json({ state, changed, removed, hasMore });
});
