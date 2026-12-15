import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { calendarEvents } from "@/db/schema";
import { newId } from "@/lib/ids";
import type { CalendarWebhookUser } from "./webhook-event-utils";
import { claimClientEventId, idTaken, replayed } from "./client-ids";
import { parseExcludedOccurrences } from "./recurrence";
import { emitCalendarWrites } from "@/lib/calendar/webhook-events";

/**
 * The writes behind `PATCH` and `DELETE /api/calendar/events/<id>` (B9 of the macOS plan): the answers about the
 * event itself, the client's id for a new row, and the two writes of a split or a single occurrence, in one batch.
 */

export type CalendarEventRow = typeof calendarEvents.$inferSelect;

/** A 404 about the event itself: the module guard's own 404 carries no code, so an app can tell them apart. */
export const eventNotFound = () =>
	NextResponse.json({ error: "Event not found", code: "EVENT_NOT_FOUND" }, { status: 404 });

/** The occurrence, or the part of the series from it, is no longer there. */
export const occurrenceGone = (error = "Occurrence not found") =>
	NextResponse.json({ error, code: "OCCURRENCE_GONE" }, { status: 404 });

/** What a write did, in the shape of `GET /api/calendar/changes`, next to the `ok` the web reads. */
export const written = (changed: CalendarEventRow[], removed: string[] = [], replayed = false) =>
	NextResponse.json({ ok: true, changed, removed, ...(replayed ? { replayed: true } : {}) });

export function scopeProblem(scope: unknown): NextResponse | null {
	return scope === undefined || scope === "occurrence" || scope === "following"
		? null
		: NextResponse.json({ error: "Invalid scope" }, { status: 400 });
}

/** Whether a series still has the occurrence the id names: it repeats, and the time is within its range. */
export function hasOccurrence(series: CalendarEventRow, startsAt: Date): boolean {
	if (series.repeat === "none" || startsAt < series.startsAt) return false;
	return !series.repeatUntil || startsAt < series.repeatUntil;
}

export async function ownEvent(env: CloudflareEnv, userId: string, id: string): Promise<CalendarEventRow | undefined> {
	const [row] = await getDb(env)
		.select()
		.from(calendarEvents)
		.where(and(eq(calendarEvents.id, id), eq(calendarEvents.userId, userId)))
		.limit(1);
	return row;
}

/**
 * The client's id for the row a split or a moved occurrence writes, looked at before any other check: once a split
 * went through, the series ends where the retry asks to split it, so the checks after it would answer 404. A retry
 * is answered with that row and the series as they are now.
 */
export async function claimNewRowId(
	env: CloudflareEnv,
	userId: string,
	value: unknown,
	seriesId: string,
): Promise<{ response: NextResponse } | { id: string | null }> {
	if (value === undefined) return { id: null };
	const claim = await claimClientEventId(env, userId, value);
	if (claim.kind === "refused") return { response: claim.response };
	if (claim.kind === "free") return { id: claim.id };
	const series = await ownEvent(env, userId, seriesId);
	const rows = series && series.id !== claim.row.id ? [claim.row, series] : [claim.row];
	return { response: written(rows, [], true) };
}

/** The series with one more time taken out of it. */
export function withExcluded(series: CalendarEventRow, time: number, now: Date): CalendarEventRow {
	const excluded = parseExcludedOccurrences(series.excludedOccurrences);
	return { ...series, excludedOccurrences: JSON.stringify([...excluded, time]), updatedAt: now };
}

/**
 * Writes a new row (a split's new series, or one occurrence made its own event) and the change to the series it
 * came from in one batch, so a retry never finds the series changed without the row that continues it.
 */
export async function writeWithSeries(
	env: CloudflareEnv,
	user: CalendarWebhookUser,
	row: CalendarEventRow,
	series: CalendarEventRow,
	change: Partial<CalendarEventRow>,
): Promise<void> {
	const db = getDb(env);
	await db.batch([
		db.insert(calendarEvents).values(row),
		db
			.update(calendarEvents)
			.set({ ...change, updatedAt: series.updatedAt })
			.where(eq(calendarEvents.id, series.id)),
	]);
	await emitCalendarWrites(user, [
		["created", row],
		["updated", series],
	]);
}

/** A new row made from `base`: the client's id when it sent one, else a new one. */
export function newRow(
	base: CalendarEventRow,
	id: string | null,
	now: Date,
	fields: Partial<CalendarEventRow>,
): CalendarEventRow {
	return { ...base, ...fields, id: id ?? newId("evt"), createdAt: now, updatedAt: now };
}

/**
 * Inserts a new event, tells about it, and returns the stored row. When the id was taken between the check and the
 * insert (a concurrent retry of the same create, or another user), it answers as the check would have.
 */
export async function insertCreated(
	env: CloudflareEnv,
	user: CalendarWebhookUser,
	values: typeof calendarEvents.$inferInsert & { id: string },
): Promise<CalendarEventRow | NextResponse> {
	const db = getDb(env);
	const [stored] = await db.insert(calendarEvents).values(values).onConflictDoNothing().returning();
	if (!stored) {
		const [row] = await db.select().from(calendarEvents).where(eq(calendarEvents.id, values.id)).limit(1);
		return row?.userId === user.id ? replayed(row) : idTaken();
	}
	await emitCalendarWrites(user, [["created", stored]]);
	return stored;
}
