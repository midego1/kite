import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { inJsonArray } from "@/db/chunk-utils";
import { calendarEvents } from "@/db/schema";
import {
	canCalculateChanges,
	formatCalendarState,
	planChangesPage,
	CALENDAR_CHANGES_PAGE,
	type CalendarChangeHead,
	type CalendarChangeState,
} from "./changes-utils";

type CalendarEventRow = typeof calendarEvents.$inferSelect;

export type CalendarChanges =
	| { ok: true; state: string; changed: CalendarEventRow[]; removed: string[]; hasMore: boolean }
	| { ok: false; reason: "migration_pending" | "cannot_calculate" };

/** Where the log stands, read before its rows; null before migration 0118. */
async function readChangeHead(env: CloudflareEnv): Promise<CalendarChangeHead | null> {
	try {
		const row = await env.DB.prepare(
			`SELECT epoch, pruned_seq AS prunedSeq, (SELECT max(seq) FROM calendar_changes) AS maxSeq
			FROM calendar_change_state WHERE id = 1`,
		).first<{ epoch: string; prunedSeq: number; maxSeq: number | null }>();
		if (!row) return null;
		return { epoch: row.epoch, prunedSeq: row.prunedSeq, headSeq: Math.max(row.prunedSeq, row.maxSeq ?? 0) };
	} catch (error) {
		if (/no such table/i.test(String(error))) return null;
		throw error;
	}
}

/**
 * The user's calendar changes after `since` (GET /api/calendar/changes): the current rows of the events that changed
 * and the ids of those gone, at most one page of the log at a time. Without `since` it answers only the state to
 * start from, which an app reads before it fetches its first window, so nothing written in between is missed.
 */
export async function readCalendarChanges(
	env: CloudflareEnv,
	userId: string,
	since: CalendarChangeState | null,
): Promise<CalendarChanges> {
	const head = await readChangeHead(env);
	if (!head) return { ok: false, reason: "migration_pending" };
	if (!since)
		return { ok: true, state: formatCalendarState(head.epoch, head.headSeq), changed: [], removed: [], hasMore: false };
	if (!canCalculateChanges(since, head)) return { ok: false, reason: "cannot_calculate" };
	const { results } = await env.DB.prepare(
		`SELECT seq, event_id AS eventId FROM calendar_changes
		WHERE user_id = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT ?`,
	)
		.bind(userId, since.seq, head.headSeq, CALENDAR_CHANGES_PAGE + 1)
		.all<{ seq: number; eventId: string }>();
	const page = planChangesPage(results, head.headSeq);
	const changed = page.eventIds.length
		? await getDb(env)
				.select()
				.from(calendarEvents)
				.where(and(eq(calendarEvents.userId, userId), inJsonArray(calendarEvents.id, page.eventIds)))
		: [];
	const present = new Set(changed.map((row) => row.id));
	return {
		ok: true,
		state: formatCalendarState(head.epoch, page.seq),
		changed,
		removed: page.eventIds.filter((id) => !present.has(id)),
		hasMore: page.hasMore,
	};
}
