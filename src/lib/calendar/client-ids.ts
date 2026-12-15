import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { calendarEvents } from "@/db/schema";
import { isClientEventId } from "./changes-utils";

type CalendarEventRow = typeof calendarEvents.$inferSelect;

/**
 * What an id the client chose (B9 of the macOS plan) already names: nothing, one of this user's events (a retried
 * write, answered with that row and `replayed: true`), or another user's event (409 `ID_TAKEN`, nothing written).
 * A value that is no client id answers 400 at once.
 */
export type ClientIdClaim =
	{ kind: "free"; id: string } | { kind: "own"; row: CalendarEventRow } | { kind: "refused"; response: NextResponse };

export async function claimClientEventId(env: CloudflareEnv, userId: string, id: unknown): Promise<ClientIdClaim> {
	if (!isClientEventId(id))
		return {
			kind: "refused",
			response: NextResponse.json(
				{ error: "An event id is evt_ followed by 21 to 36 letters, digits, _ or -", code: "INVALID_ID" },
				{ status: 400 },
			),
		};
	const [row] = await getDb(env).select().from(calendarEvents).where(eq(calendarEvents.id, id)).limit(1);
	if (!row) return { kind: "free", id };
	if (row.userId === userId) return { kind: "own", row };
	return { kind: "refused", response: idTaken() };
}

/** Another user's event holds the id; the app makes a new one. */
export function idTaken(): NextResponse {
	return NextResponse.json({ error: "This event id is already in use", code: "ID_TAKEN" }, { status: 409 });
}

export const replayed = (row: CalendarEventRow) => NextResponse.json({ event: row, replayed: true });

/** `POST`'s `id`: none (the server makes one), free, or answered at once (a retry, or refused). */
export async function claimCreateId(
	env: CloudflareEnv,
	userId: string,
	value: unknown,
): Promise<{ id: string | null } | { response: NextResponse }> {
	if (value === undefined) return { id: null };
	const claim = await claimClientEventId(env, userId, value);
	if (claim.kind === "free") return { id: claim.id };
	return { response: claim.kind === "own" ? replayed(claim.row) : claim.response };
}
