import { and, eq, gte, lt, ne, or } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { calendarEvents } from "@/db/schema";
import { getEnv } from "@/lib/cloudflare";
import { newId } from "@/lib/ids";
import { listedAttendees, listedAttendeesBody, sendInvitationMail } from "@/lib/calendar/invitation-mail";
import { createCalendarInvitation } from "@/lib/calendar/utils";
import { normalizeCalendarColor } from "@/lib/calendar/colors";
import { DEFAULT_REPEAT_DAYS, normalizeCalendarRepeat, normalizeCalendarRepeatDays } from "@/lib/calendar/recurrence";
import type { CalendarEventInput } from "./types";
import { getRequestTimeZone, normalizeTimeZone } from "@/lib/time/utils";
import { authorizeCalendarRequest, calendarKeyCanSendInvitations } from "@/lib/calendar/api-auth";
import { claimCreateId } from "@/lib/calendar/client-ids";
import { insertCreated } from "@/lib/calendar/event-writes";
import { withModule } from "@/lib/modules/route-guard";

export const GET = withModule("calendar", async (request, { checkUser }) => {
	const env = getEnv();
	const { user, error } = await authorizeCalendarRequest(env, request, "calendar:read");
	if (error) return error;
	const denied = await checkUser(user);
	if (denied) return denied;
	const url = new URL(request.url);
	const start = new Date(url.searchParams.get("start") ?? Date.now());
	const end = new Date(url.searchParams.get("end") ?? start.getTime() + 31 * 86_400_000);
	const events = await getDb(env)
		.select()
		.from(calendarEvents)
		.where(
			and(
				eq(calendarEvents.userId, user.id),
				lt(calendarEvents.startsAt, end),
				or(gte(calendarEvents.endsAt, start), ne(calendarEvents.repeat, "none")),
			),
		)
		.orderBy(calendarEvents.startsAt);
	return NextResponse.json({ events });
});

/** A monthly series' day of the month, when the client sent a usable one. */
function monthDay(value: number | undefined): number | null {
	return Number.isInteger(value) && value! >= 1 && value! <= 31 ? value! : null;
}

export const POST = withModule("calendar", async function POST(request, { checkAuth }) {
	const env = getEnv();
	const { user, key, app, error } = await checkAuth(authorizeCalendarRequest(env, request, "calendar:write"));
	if (error) return error;
	const input = (await request.json()) as CalendarEventInput;
	// A retried create with the client's own id answers the event it already made, and sends no invitation again.
	const claim = await claimCreateId(env, user.id, input.id);
	if ("response" in claim) return claim.response;
	const startsAt = new Date(input.startsAt);
	const endsAt = new Date(input.endsAt);
	if (!input.title?.trim() || Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()) || endsAt <= startsAt)
		return NextResponse.json({ error: "Enter a title and valid event times" }, { status: 400 });
	const repeat = normalizeCalendarRepeat(input.repeat);
	const repeatDays = repeat === "weekdays" ? normalizeCalendarRepeatDays(input.repeatDays ?? DEFAULT_REPEAT_DAYS) : [];
	if (repeat === "weekdays" && repeatDays.length === 0)
		return NextResponse.json({ error: "Choose at least one weekday" }, { status: 400 });
	const attendees = (input.attendees ?? [])
		.map((email) => email.trim())
		.filter((email) => /^\S+@\S+\.\S+$/.test(email));
	const invitationMailbox = attendees.length ? input.mailboxId : undefined;
	if (invitationMailbox && !calendarKeyCanSendInvitations({ key, app }, invitationMailbox))
		return NextResponse.json(
			{ error: "Sending invitations requires mail send permission for this mailbox" },
			{ status: 403 },
		);
	// Asked before the event is saved, so a refused invitation never leaves an event behind.
	const listed = await listedAttendees(user, attendees, invitationMailbox);
	if (listed.length) return NextResponse.json(listedAttendeesBody(listed), { status: 409 });
	const event = {
		id: claim.id ?? newId("evt"),
		userId: user.id,
		mailboxId: input.mailboxId ?? null,
		title: input.title.trim(),
		description: input.description?.trim() ?? "",
		location: input.location?.trim() ?? "",
		attendees: JSON.stringify(attendees),
		color: normalizeCalendarColor(input.color),
		repeat,
		repeatDays: JSON.stringify(repeatDays),
		repeatAnchorDay: repeat === "monthly" ? monthDay(input.repeatAnchorDay) : null,
		startsAt,
		endsAt,
	};
	const savedEvent = {
		...event,
		timeZone: input.timeZone ? normalizeTimeZone(input.timeZone) : getRequestTimeZone(request, user.timeZone),
	};
	const stored = await insertCreated(env, user, savedEvent);
	if (stored instanceof NextResponse) return stored;
	if (invitationMailbox) {
		await sendInvitationMail(user, {
			mailboxId: invitationMailbox,
			from: input.from,
			attendees,
			kind: "invitation",
			event,
			file: createCalendarInvitation({ ...event, uid: event.id }),
		});
	}
	return NextResponse.json({ event: stored });
});
