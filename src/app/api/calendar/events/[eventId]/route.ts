import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { calendarEvents } from "@/db/schema";
import { getEnv } from "@/lib/cloudflare";
import { listedAttendees, listedAttendeesBody, sendInvitationMail } from "@/lib/calendar/invitation-mail";
import { createCalendarInvitation } from "@/lib/calendar/utils";
import type { CalendarEventInput } from "../types";
import type { CalendarEventRouteParams as RouteParams } from "./types";
import { normalizeCalendarColor } from "@/lib/calendar/colors";
import {
	DEFAULT_REPEAT_DAYS,
	normalizeCalendarRepeat,
	normalizeCalendarRepeatDays,
	parseCalendarOccurrenceId,
	parseCalendarRepeatDays,
	parseExcludedOccurrences,
} from "@/lib/calendar/recurrence";
import { getRequestTimeZone, normalizeTimeZone } from "@/lib/time/utils";
import { authorizeCalendarRequest, calendarKeyCanSendInvitations } from "@/lib/calendar/api-auth";
import type { CalendarPrincipal } from "@/lib/calendar/api-auth-types";
import type { users } from "@/db/schema";
import { emitCalendarWrites } from "@/lib/calendar/webhook-events";
import {
	claimNewRowId,
	eventNotFound,
	hasOccurrence,
	newRow,
	occurrenceGone,
	ownEvent,
	scopeProblem,
	stillHasTime,
	stillRunsPast,
	withTimeExcluded,
	writeWithSeries,
	written,
	type CalendarEventRow,
} from "@/lib/calendar/event-writes";
import { withModule } from "@/lib/modules/route-guard";

/** The time was taken out of the series already, by this or another request. */
const occurrenceMoved = () => NextResponse.json({ error: "Occurrence already moved" }, { status: 409 });

type Occurrence = { seriesId: string; startsAt: Date };
type User = typeof users.$inferSelect;

/** What a `PATCH` checked before writing anything. */
type PatchPlan = {
	existing: CalendarEventRow;
	startsAt: Date;
	endsAt: Date;
	effectiveFrom: Date | undefined;
	attendees: string[];
	invitationMailbox: string | null;
};

function eventTimes(input: CalendarEventInput, occurrence: Occurrence | null) {
	const startsAt = new Date(input.startsAt);
	const endsAt = new Date(input.endsAt);
	const effectiveFrom = input.effectiveFrom ? new Date(input.effectiveFrom) : occurrence?.startsAt;
	if (!input.title?.trim() || Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()) || endsAt <= startsAt)
		return NextResponse.json({ error: "Enter a title and valid event times" }, { status: 400 });
	if (effectiveFrom && Number.isNaN(effectiveFrom.getTime()))
		return NextResponse.json({ error: "Invalid repeat start" }, { status: 400 });
	return { startsAt, endsAt, effectiveFrom };
}

/** The 404s about the event and the occurrence the id names, before anything is written. */
function rangeProblem(existing: CalendarEventRow, occurrence: Occurrence | null, effectiveFrom: Date | undefined) {
	if (occurrence && !hasOccurrence(existing, occurrence.startsAt)) return occurrenceGone();
	if (existing.repeat !== "none" && effectiveFrom && existing.repeatUntil && effectiveFrom >= existing.repeatUntil)
		return occurrenceGone("No future occurrences remain");
	return null;
}

async function planPatch(
	env: CloudflareEnv,
	user: User,
	principal: CalendarPrincipal,
	input: CalendarEventInput,
	eventId: string,
	occurrence: Occurrence | null,
): Promise<PatchPlan | NextResponse> {
	const problem = scopeProblem(input.scope);
	if (problem) return problem;
	const times = eventTimes(input, occurrence);
	if (times instanceof NextResponse) return times;
	const existing = await ownEvent(env, user.id, occurrence?.seriesId ?? eventId);
	if (!existing) return eventNotFound();
	const outside = rangeProblem(existing, occurrence, times.effectiveFrom);
	if (outside) return outside;
	const attendees = (input.attendees ?? [])
		.map((email) => email.trim())
		.filter((email) => /^\S+@\S+\.\S+$/.test(email));
	// Invitations go out only from the event's mailbox, and only when the editor chose a From address.
	const invitationMailbox = attendees.length && input.from ? existing.mailboxId : null;
	if (invitationMailbox && !calendarKeyCanSendInvitations(principal, invitationMailbox))
		return NextResponse.json(
			{ error: "Sending invitations requires mail send permission for this mailbox" },
			{ status: 403 },
		);
	// Asked before anything is written, so a refused invitation never leaves a half-saved change behind.
	const listed = await listedAttendees(user, attendees, invitationMailbox);
	if (listed.length) return NextResponse.json(listedAttendeesBody(listed), { status: 409 });
	return { existing, ...times, attendees, invitationMailbox };
}

async function sendUpdate(user: User, plan: PatchPlan, from: string | undefined, event: CalendarEventRow, uid: string) {
	if (!plan.invitationMailbox) return;
	await sendInvitationMail(user, {
		mailboxId: plan.invitationMailbox,
		from,
		attendees: plan.attendees,
		kind: "update",
		event,
		file: createCalendarInvitation({ ...event, uid }),
	});
}

/**
 * Only this occurrence: its time leaves the series and the changed occurrence becomes a row of its own, past or
 * future, in one batch. The web's "move to the past" is the same operation, limited to past times.
 */
async function moveOccurrence(
	env: CloudflareEnv,
	user: User,
	plan: PatchPlan,
	input: CalendarEventInput,
	occurrence: Occurrence | null,
	id: string | null,
) {
	if (!occurrence || (input.moveOccurrenceToPast && plan.startsAt >= new Date()))
		return NextResponse.json(
			{
				error: input.moveOccurrenceToPast
					? "Choose a past time for this occurrence"
					: "Choose one occurrence of a repeating event",
			},
			{ status: 400 },
		);
	const { existing } = plan;
	const time = occurrence.startsAt.getTime();
	if (parseExcludedOccurrences(existing.excludedOccurrences).includes(time)) return occurrenceMoved();
	const now = new Date();
	const moved = newRow(existing, id, now, {
		title: input.title.trim(),
		description: input.description?.trim() ?? "",
		location: input.location?.trim() ?? "",
		attendees: JSON.stringify(plan.attendees),
		color: normalizeCalendarColor(input.color ?? existing.color),
		repeat: "none",
		repeatDays: "[]",
		repeatAnchorDay: null,
		repeatUntil: null,
		excludedOccurrences: "[]",
		startsAt: plan.startsAt,
		endsAt: plan.endsAt,
	});
	const result = await writeWithSeries(env, user, moved, existing.id, {
		change: { excludedOccurrences: withTimeExcluded(time) },
		guard: stillHasTime(time),
		lost: occurrenceMoved,
	});
	if ("response" in result) return result.response;
	await sendUpdate(user, plan, input.from, moved, moved.id);
	return written(result.written);
}

function repeatFields(input: CalendarEventInput, existing: CalendarEventRow) {
	const repeat = normalizeCalendarRepeat(input.repeat ?? existing.repeat);
	const storedDays =
		existing.repeat === "weekdays" ? parseCalendarRepeatDays(existing.repeatDays) : DEFAULT_REPEAT_DAYS;
	const repeatDays = repeat === "weekdays" ? normalizeCalendarRepeatDays(input.repeatDays ?? storedDays) : [];
	if (repeat === "weekdays" && repeatDays.length === 0)
		return NextResponse.json({ error: "Choose at least one weekday" }, { status: 400 });
	const anchor = input.repeatAnchorDay;
	const validAnchor = Number.isInteger(anchor) && anchor! >= 1 && anchor! <= 31 ? anchor! : null;
	const repeatAnchorDay = repeat === "monthly" ? (validAnchor ?? existing.repeatAnchorDay) : null;
	return {
		repeat,
		repeatDays: JSON.stringify(repeatDays),
		repeatAnchorDay,
		repeatUntil: repeat === "none" ? null : existing.repeatUntil,
	};
}

/** The event, or with an occurrence or `effectiveFrom` inside a series, the series from there on as a new one. */
async function updateEvent(
	env: CloudflareEnv,
	request: Request,
	user: User,
	plan: PatchPlan,
	input: CalendarEventInput,
	id: string | null,
) {
	const { existing, startsAt, endsAt } = plan;
	const repeat = repeatFields(input, existing);
	if (repeat instanceof NextResponse) return repeat;
	const timeZone = input.timeZone
		? normalizeTimeZone(input.timeZone)
		: (existing.timeZone ?? getRequestTimeZone(request, user.timeZone));
	const event: CalendarEventRow = {
		...existing,
		...repeat,
		timeZone,
		title: input.title.trim(),
		description: input.description?.trim() ?? "",
		location: input.location?.trim() ?? "",
		attendees: JSON.stringify(plan.attendees),
		color: normalizeCalendarColor(input.color ?? existing.color),
		startsAt,
		endsAt,
	};
	const splitAt = existing.repeat !== "none" ? plan.effectiveFrom : null;
	const now = new Date();
	let changed: CalendarEventRow[];
	if (splitAt && splitAt > existing.startsAt) {
		const split = newRow(event, id, now, {});
		const result = await writeWithSeries(env, user, split, existing.id, {
			change: { repeatUntil: splitAt },
			guard: stillRunsPast(splitAt),
			lost: () => occurrenceGone("No future occurrences remain"),
		});
		if ("response" in result) return result.response;
		changed = result.written;
	} else {
		await getDb(env)
			.update(calendarEvents)
			.set({
				title: event.title,
				description: event.description,
				location: event.location,
				attendees: event.attendees,
				color: event.color,
				...repeat,
				timeZone,
				startsAt,
				endsAt,
				updatedAt: now,
			})
			.where(eq(calendarEvents.id, existing.id));
		await emitCalendarWrites(user, [["updated", event]]);
		changed = [{ ...event, updatedAt: now }];
	}
	await sendUpdate(user, plan, input.from, event, existing.id);
	return written(changed);
}

export const PATCH = withModule<RouteParams>("calendar", async function PATCH(request, { params, checkAuth }) {
	const env = getEnv();
	const { user, key, app, error } = await checkAuth(authorizeCalendarRequest(env, request, "calendar:write"));
	if (error) return error;
	const { eventId } = await params;
	const occurrence = parseCalendarOccurrenceId(eventId);
	const input = (await request.json()) as CalendarEventInput;
	const claim = await claimNewRowId(env, user.id, input.newId, occurrence?.seriesId ?? eventId);
	if ("response" in claim) return claim.response;
	const plan = await planPatch(env, user, { key, app }, input, eventId, occurrence);
	if (plan instanceof NextResponse) return plan;
	if (input.scope === "occurrence" || input.moveOccurrenceToPast)
		return moveOccurrence(env, user, plan, input, occurrence, claim.id);
	return updateEvent(env, request, user, plan, input, claim.id);
});

/**
 * Only this occurrence: its time joins the series' exclusions, appended in the statement so a change to the series at
 * the same time keeps its own. A retry, or another request that excluded it first, is answered as done.
 */
async function removeOccurrence(env: CloudflareEnv, user: User, existing: CalendarEventRow, occurrence: Occurrence) {
	const time = occurrence.startsAt.getTime();
	if (parseExcludedOccurrences(existing.excludedOccurrences).includes(time)) return written([existing], [], true);
	if (!hasOccurrence(existing, occurrence.startsAt)) return occurrenceGone();
	const [series] = await getDb(env)
		.update(calendarEvents)
		.set({ excludedOccurrences: withTimeExcluded(time), updatedAt: new Date() })
		.where(and(eq(calendarEvents.id, existing.id), stillHasTime(time)))
		.returning();
	if (!series) {
		const current = await ownEvent(env, user.id, existing.id);
		return current ? written([current], [], true) : eventNotFound();
	}
	await emitCalendarWrites(user, [["updated", series]]);
	return written([series]);
}

/** The event, or a series from an occurrence or `effectiveFrom` onward. */
async function removeEvent(
	env: CloudflareEnv,
	user: User,
	existing: CalendarEventRow,
	effectiveFrom: Date | undefined,
) {
	const db = getDb(env);
	if (existing.repeat !== "none" && effectiveFrom && effectiveFrom > existing.startsAt) {
		const series = { ...existing, repeatUntil: effectiveFrom, updatedAt: new Date() };
		await db
			.update(calendarEvents)
			.set({ repeatUntil: effectiveFrom, updatedAt: series.updatedAt })
			.where(eq(calendarEvents.id, existing.id));
		await emitCalendarWrites(user, [["updated", existing]]);
		return written([series]);
	}
	await db.delete(calendarEvents).where(eq(calendarEvents.id, existing.id));
	await emitCalendarWrites(user, [["deleted", existing]]);
	return written([], [existing.id]);
}

export const DELETE = withModule<RouteParams>("calendar", async (request, { params, checkAuth }) => {
	const env = getEnv();
	const { user, error } = await checkAuth(authorizeCalendarRequest(env, request, "calendar:write"));
	if (error) return error;
	const { eventId } = await params;
	const occurrence = parseCalendarOccurrenceId(eventId);
	const input = (await request.json().catch(() => ({}))) as Partial<CalendarEventInput>;
	const problem = scopeProblem(input.scope);
	if (problem) return problem;
	const onlyThis = input.scope === "occurrence";
	if (onlyThis && !occurrence)
		return NextResponse.json({ error: "Choose one occurrence of a repeating event" }, { status: 400 });
	const effectiveFrom = input.effectiveFrom ? new Date(input.effectiveFrom) : occurrence?.startsAt;
	if (!onlyThis && effectiveFrom && Number.isNaN(effectiveFrom.getTime()))
		return NextResponse.json({ error: "Invalid repeat start" }, { status: 400 });
	const existing = await ownEvent(env, user.id, occurrence?.seriesId ?? eventId);
	if (!existing) return eventNotFound();
	if (onlyThis) return removeOccurrence(env, user, existing, occurrence!);
	if (occurrence && !hasOccurrence(existing, occurrence.startsAt)) return occurrenceGone();
	return removeEvent(env, user, existing, effectiveFrom);
});
