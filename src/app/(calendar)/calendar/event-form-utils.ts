import { normalizeCalendarColor } from "@/lib/calendar/colors";
import { DEFAULT_REPEAT_DAYS, parseCalendarRepeatDays } from "@/lib/calendar/recurrence";
import { DEFAULT_FOLDER_COLOR } from "@/lib/folders/colors";
import { getUserTimeZone, parseUserDateTimeLocal } from "@/lib/time/utils";
import type { EventForm, EventSave, EventSender } from "./event-form-types";
import type { CalendarEvent } from "./types";
import {
	calendarAnchorDay,
	calendarTimeZone,
	dateKey,
	formatLocalDateTime,
	rescheduleCalendarOccurrence,
} from "./utils";

const NO_OCCURRENCES_LEFT = "No future occurrences remain to update.";

export function newEventForm(start: Date): EventForm {
	return {
		title: "",
		color: DEFAULT_FOLDER_COLOR,
		repeat: "none",
		repeatDays: DEFAULT_REPEAT_DAYS,
		startsAt: formatLocalDateTime(start),
		endsAt: formatLocalDateTime(new Date(start.getTime() + 60 * 60_000)),
		guests: "",
		location: "",
		description: "",
	};
}

export function eventForm(event: CalendarEvent): EventForm {
	return {
		title: event.title,
		color: normalizeCalendarColor(event.color),
		repeat: event.repeat,
		repeatDays: event.repeat === "weekdays" ? parseCalendarRepeatDays(event.repeatDays) : DEFAULT_REPEAT_DAYS,
		startsAt: formatLocalDateTime(new Date(event.startsAt)),
		endsAt: formatLocalDateTime(new Date(event.endsAt)),
		guests: JSON.parse(event.attendees || "[]").join(", "),
		location: event.location ?? "",
		description: event.description ?? "",
	};
}

export function canSaveEventForm(form: EventForm): boolean {
	const start = parseUserDateTimeLocal(form.startsAt);
	const end = parseUserDateTimeLocal(form.endsAt);
	return Boolean(
		form.title.trim() && start && end && end > start && !(form.repeat === "weekdays" && form.repeatDays.length === 0),
	);
}

function senderAddress(sender: EventSender | null): string {
	return sender?.senderAddresses?.[0] ?? (sender ? `${sender.localPart}@${sender.hostname}` : "");
}

/** An untouched field keeps the stored instant, with its seconds and its side of a repeated hour. */
function editedInstant(value: string, stored: string | undefined): Date | null {
	return stored && value === formatLocalDateTime(new Date(stored)) ? new Date(stored) : parseUserDateTimeLocal(value);
}

/** The day of the month a series repeats on: a monthly event that stays on its date keeps the day it had. */
function anchorDay(event: CalendarEvent | null, sameDate: boolean, start: Date): number {
	if (event?.repeat === "monthly" && sameDate)
		return event.repeatAnchorDay ?? calendarAnchorDay(event, new Date(event.seriesStartsAt ?? event.startsAt));
	return calendarAnchorDay(event, start);
}

/**
 * The body of a save from the editor. A repeating event changes from now on, except when the occurrence is moved into
 * the past, which moves that one alone.
 */
export function editorSave(
	editing: CalendarEvent | null,
	form: EventForm,
	sender: EventSender | null,
	now = new Date(),
): EventSave {
	const start = editedInstant(form.startsAt, editing?.startsAt);
	const end = editedInstant(form.endsAt, editing?.endsAt);
	if (!start || !end || end <= start) return { error: "Enter valid event times." };
	const repeating = Boolean(editing && editing.repeat !== "none");
	const movingToPast = Boolean(
		editing && repeating && start.getTime() < now.getTime() && start.getTime() !== new Date(editing.startsAt).getTime(),
	);
	const effectiveFrom = repeating && !movingToPast ? now : null;
	let saved = { startsAt: start, endsAt: end };
	if (editing && effectiveFrom) {
		const next = rescheduleCalendarOccurrence(editing, start, end, effectiveFrom);
		if (!next) return { error: NO_OCCURRENCES_LEFT };
		saved = next;
	}
	const sameDate =
		!!editing && form.startsAt.slice(0, 10) === formatLocalDateTime(new Date(editing.startsAt)).slice(0, 10);
	return {
		body: {
			title: form.title,
			startsAt: saved.startsAt.toISOString(),
			endsAt: saved.endsAt.toISOString(),
			color: form.color,
			repeat: form.repeat,
			repeatDays: form.repeatDays,
			repeatAnchorDay: anchorDay(editing, sameDate, start),
			effectiveFrom: effectiveFrom?.toISOString(),
			moveOccurrenceToPast: movingToPast,
			attendees: form.guests.split(","),
			// An edit keeps the zone the event repeats in; a new event takes the viewer's.
			timeZone: editing ? calendarTimeZone(editing) : getUserTimeZone(),
			description: form.description,
			location: form.location,
			mailboxId: sender?.id,
			from: senderAddress(sender),
		},
	};
}

/** The body of a save after an event was dragged or resized: everything else stays as stored. */
export function timeChangeSave(
	event: CalendarEvent,
	startsAt: Date,
	endsAt: Date,
	sender: EventSender | null,
	now = new Date(),
): EventSave {
	const movingToPast = event.repeat !== "none" && startsAt.getTime() < now.getTime();
	const effectiveFrom = event.repeat !== "none" && !movingToPast ? now : null;
	let saved = { startsAt, endsAt };
	if (effectiveFrom) {
		const next = rescheduleCalendarOccurrence(event, startsAt, endsAt, effectiveFrom);
		if (!next) return { error: NO_OCCURRENCES_LEFT };
		saved = next;
	}
	return {
		body: {
			title: event.title,
			description: event.description,
			location: event.location,
			attendees: JSON.parse(event.attendees || "[]"),
			color: event.color,
			repeat: event.repeat,
			repeatDays: parseCalendarRepeatDays(event.repeatDays),
			timeZone: calendarTimeZone(event),
			repeatAnchorDay: anchorDay(event, dateKey(startsAt) === dateKey(new Date(event.startsAt)), startsAt),
			effectiveFrom: effectiveFrom?.toISOString(),
			moveOccurrenceToPast: movingToPast,
			startsAt: saved.startsAt.toISOString(),
			endsAt: saved.endsAt.toISOString(),
			from: senderAddress(sender),
		},
	};
}
