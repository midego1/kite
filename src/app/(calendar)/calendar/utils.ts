import type { CalendarEvent, CalendarEventTimes, CalendarView, EventGroup, EventResizeEdge } from "./types";
import type { FolderColor } from "@/lib/folders/types";
import type { CalendarRepeat } from "@/lib/calendar/types";
import { parseCalendarRepeatDays, parseExcludedOccurrences } from "@/lib/calendar/recurrence";
import {
	dateFromZonedFields,
	formatUserDateTimeLocal,
	getUserTimeZone,
	isValidTimeZone,
	normalizeTimeZone,
	parseUserDateTimeLocal,
	zonedDateFields,
} from "@/lib/time/utils";
import { isolateDirection } from "@/lib/bidi-utils";
import { currentLocale } from "@/lib/i18n/translator";

export const CALENDAR_START_HOUR = 0;
export const CALENDAR_END_HOUR = 24;
export const CALENDAR_HOUR_HEIGHT = 36;
export const CALENDAR_GRID_CLASSES: Record<CalendarView, string> = {
	week: "w-full min-w-190",
	day: "w-full min-w-90",
	month: "w-full min-w-140",
};
export const UPCOMING_BATCH_SIZE = 14;
export const TENTATIVE_EVENT_CLASSES = "border border-dashed border-current";
export const WEEKDAY_OPTIONS = [
	{ value: 0, label: "Sun" },
	{ value: 1, label: "Mon" },
	{ value: 2, label: "Tue" },
	{ value: 3, label: "Wed" },
	{ value: 4, label: "Thu" },
	{ value: 5, label: "Fri" },
	{ value: 6, label: "Sat" },
] as const;

export const EVENT_COLOR_CLASSES: Record<FolderColor, string> = {
	"#2563eb": "bg-blue-600 text-white",
	"#7c3aed": "bg-violet-600 text-white",
	"#db2777": "bg-pink-600 text-white",
	"#dc2626": "bg-red-600 text-white",
	"#ea580c": "bg-orange-600 text-white",
	"#d97706": "bg-amber-600 text-white",
	"#16a34a": "bg-green-600 text-white",
	"#0d9488": "bg-teal-600 text-white",
};

export const PAST_EVENT_COLOR_CLASSES: Record<FolderColor, string> = {
	"#2563eb": "bg-blue-200 text-blue-900",
	"#7c3aed": "bg-violet-200 text-violet-900",
	"#db2777": "bg-pink-200 text-pink-900",
	"#dc2626": "bg-red-200 text-red-900",
	"#ea580c": "bg-orange-200 text-orange-900",
	"#d97706": "bg-amber-200 text-amber-900",
	"#16a34a": "bg-green-200 text-green-900",
	"#0d9488": "bg-teal-200 text-teal-900",
};

let readTimeZone: string | null = null;

/**
 * `getUserTimeZone` for a calendar's many sums. It reads storage and builds two formatters every time, and drawing
 * one week asks hundreds of times, so the answer is kept for the rest of the running task: a render or a drag move
 * reads it once, and the next one reads it again.
 */
export function userTimeZone(): string {
	if (readTimeZone === null) {
		readTimeZone = getUserTimeZone();
		queueMicrotask(() => {
			readTimeZone = null;
		});
	}
	return readTimeZone;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** `formatUserDate` with the formatter kept: building one costs far more than using it. */
export function formatCalendarTime(value: Date | string, options: Intl.DateTimeFormatOptions): string {
	const locale = currentLocale();
	const timeZone = userTimeZone();
	const key = `${locale}|${timeZone}|${JSON.stringify(options)}`;
	let formatter = formatters.get(key);
	if (!formatter) {
		formatter = new Intl.DateTimeFormat(locale, { ...options, timeZone });
		if (formatters.size >= 64) formatters.clear();
		formatters.set(key, formatter);
	}
	return isolateDirection(formatter.format(new Date(value)));
}

function recurringStart(
	first: Date,
	repeat: CalendarRepeat,
	index: number,
	timeZone: string,
	anchorDay?: number | null,
): Date {
	if (index === 0) return new Date(first);
	const fields = zonedDateFields(first, timeZone);
	if (repeat === "monthly") {
		const day = anchorDay ?? fields.getUTCDate();
		fields.setUTCDate(1);
		fields.setUTCMonth(fields.getUTCMonth() + index);
		const lastDay = new Date(Date.UTC(fields.getUTCFullYear(), fields.getUTCMonth() + 1, 0)).getUTCDate();
		fields.setUTCDate(Math.min(day, lastDay));
	} else {
		fields.setUTCDate(fields.getUTCDate() + index * (repeat === "weekly" ? 7 : 1));
	}
	return dateFromZonedFields(fields, timeZone);
}

const eventZones = new Map<string, string | null>();

/** The zone's canonical name, or null when the runtime does not know it; remembered per name. */
function knownZone(value: string): string | null {
	let zone = eventZones.get(value);
	if (zone === undefined) {
		zone = isValidTimeZone(value) ? normalizeTimeZone(value) : null;
		if (eventZones.size >= 64) eventZones.clear();
		eventZones.set(value, zone);
	}
	return zone;
}

/**
 * The zone a series repeats in: its own, as the feed, the assistant's tools and the apps read it, so a weekly event
 * keeps its local time across a daylight saving change wherever it is viewed. A series without a stored zone (from
 * before zones were recorded, or one the runtime does not know) and a new event repeat in the viewer's zone, as the
 * feed does for them.
 */
export function calendarTimeZone(event?: CalendarEvent | null): string {
	return (event?.timeZone && knownZone(event.timeZone)) || userTimeZone();
}

export function calendarAnchorDay(event: CalendarEvent | null, value: Date): number {
	return zonedDateFields(value, calendarTimeZone(event)).getUTCDate();
}

function recurrenceStartIndex(first: Date, repeat: CalendarRepeat, after: Date, timeZone: string): number {
	const start = zonedDateFields(first, timeZone);
	const end = zonedDateFields(after, timeZone);
	if (repeat === "monthly")
		return Math.max(
			0,
			(end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth() - 1,
		);
	return Math.max(0, Math.floor((end.getTime() - start.getTime()) / (86_400_000 * (repeat === "weekly" ? 7 : 1))) - 1);
}

export function expandCalendarEvents(events: CalendarEvent[], rangeStart: Date, rangeEnd: Date): CalendarEvent[] {
	const occurrences: CalendarEvent[] = [];
	for (const event of events) {
		const first = new Date(event.startsAt);
		const duration = new Date(event.endsAt).getTime() - first.getTime();
		if (event.repeat === "none") {
			if (first < rangeEnd && first.getTime() + duration > rangeStart.getTime()) occurrences.push(event);
			continue;
		}
		const until = event.repeatUntil ? new Date(event.repeatUntil).getTime() : Infinity;
		const repeatDays = parseCalendarRepeatDays(event.repeatDays);
		const excluded = new Set(parseExcludedOccurrences(event.excludedOccurrences));
		const timeZone = calendarTimeZone(event);
		const firstIndex = recurrenceStartIndex(first, event.repeat, new Date(rangeStart.getTime() - duration), timeZone);
		for (let index = firstIndex; index < firstIndex + 20_000; index++) {
			const startsAt = recurringStart(first, event.repeat, index, timeZone, event.repeatAnchorDay);
			if (startsAt >= rangeEnd || startsAt.getTime() >= until) break;
			if (
				excluded.has(startsAt.getTime()) ||
				(event.repeat === "weekdays" && !repeatDays.includes(zonedDateFields(startsAt, timeZone).getUTCDay()))
			)
				continue;
			const endsAt = new Date(startsAt.getTime() + duration);
			if (endsAt > rangeStart)
				occurrences.push({
					...event,
					id: `${event.id}@${startsAt.getTime()}`,
					seriesStartsAt: event.startsAt,
					startsAt: startsAt.toISOString(),
					endsAt: endsAt.toISOString(),
				});
		}
	}
	return occurrences.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}

/**
 * The event a `/calendar?event=` link names. The id is either a loaded occurrence or a recurring series id
 * (search results and record refs carry the stored id), which resolves to the occurrence on `day`, else the first loaded one.
 * A series with no occurrence in the loaded range (every one excluded, truncated or outside it) still resolves to its stored row.
 */
export function findEventForUrl(
	events: CalendarEvent[],
	id: string,
	day: Date | null,
	storedRows: CalendarEvent[] = [],
): CalendarEvent | undefined {
	const exact = events.find((item) => item.id === id);
	if (exact) return exact;
	const occurrences = events.filter((item) => item.id.startsWith(`${id}@`));
	if (occurrences.length === 0) return storedRows.find((item) => item.id === id);
	if (!day) return occurrences[0];
	const dayStart = startOfDay(day).getTime();
	return occurrences.find((item) => startOfDay(new Date(item.startsAt)).getTime() === dayStart) ?? occurrences[0];
}

export function nextCalendarOccurrence(event: CalendarEvent, after: Date): Date | null {
	const first = new Date(event.seriesStartsAt ?? event.startsAt);
	const until = event.repeatUntil ? new Date(event.repeatUntil).getTime() : Infinity;
	const repeatDays = parseCalendarRepeatDays(event.repeatDays);
	const excluded = new Set(parseExcludedOccurrences(event.excludedOccurrences));
	const timeZone = calendarTimeZone(event);
	const firstIndex = recurrenceStartIndex(first, event.repeat, after, timeZone);
	for (let index = firstIndex; index < firstIndex + 20_000; index++) {
		const startsAt = recurringStart(first, event.repeat, index, timeZone, event.repeatAnchorDay);
		if (startsAt.getTime() >= until) return null;
		if (
			startsAt < after ||
			excluded.has(startsAt.getTime()) ||
			(event.repeat === "weekdays" && !repeatDays.includes(zonedDateFields(startsAt, timeZone).getUTCDay()))
		)
			continue;
		return startsAt;
	}
	return null;
}

export function rescheduleCalendarOccurrence(
	event: CalendarEvent,
	startsAt: Date,
	endsAt: Date,
	effectiveFrom: Date,
): CalendarEventTimes | null {
	const timeZone = calendarTimeZone(event);
	const shift =
		zonedDateFields(startsAt, timeZone).getTime() - zonedDateFields(new Date(event.startsAt), timeZone).getTime();
	const threshold = dateFromZonedFields(new Date(zonedDateFields(effectiveFrom, timeZone).getTime() - shift), timeZone);
	let next = nextCalendarOccurrence(event, threshold);
	while (next) {
		const savedStart =
			shift === 0 ? next : dateFromZonedFields(new Date(zonedDateFields(next, timeZone).getTime() + shift), timeZone);
		if (savedStart >= effectiveFrom)
			return { startsAt: savedStart, endsAt: new Date(savedStart.getTime() + endsAt.getTime() - startsAt.getTime()) };
		next = nextCalendarOccurrence(event, new Date(next.getTime() + 1));
	}
	return null;
}

/** The local start of the day a `?date=YYYY-MM-DD` link names, or null when it is not a real date. */
export function calendarDateFromParam(value: string | null): Date | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? "");
	if (!match) return null;
	const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
	const fields = new Date(Date.UTC(year, month - 1, day));
	if (fields.getUTCMonth() !== month - 1 || fields.getUTCDate() !== day) return null;
	return dateFromZonedFields(fields, userTimeZone());
}

export function startOfDay(value: Date): Date {
	const fields = zonedDateFields(value, userTimeZone());
	fields.setUTCHours(0, 0, 0, 0);
	return dateFromZonedFields(fields, userTimeZone());
}

export function addDays(value: Date, days: number): Date {
	const fields = zonedDateFields(value, userTimeZone());
	fields.setUTCDate(fields.getUTCDate() + days);
	fields.setUTCHours(0, 0, 0, 0);
	return dateFromZonedFields(fields, userTimeZone());
}

export function addMonths(value: Date, months: number): Date {
	const fields = zonedDateFields(value, userTimeZone());
	fields.setUTCDate(1);
	fields.setUTCMonth(fields.getUTCMonth() + months);
	fields.setUTCHours(0, 0, 0, 0);
	return dateFromZonedFields(fields, userTimeZone());
}
export function navigateCalendar(value: Date, view: CalendarView, direction: number): Date {
	return view === "month" ? addMonths(value, direction) : addDays(value, direction * (view === "week" ? 7 : 1));
}

export function startOfMonth(value: Date): Date {
	return addMonths(value, 0);
}

export function defaultCalendarStart(day: Date): Date {
	const hour = Math.min(
		Math.max(zonedDateFields(new Date(), userTimeZone()).getUTCHours() + 1, CALENDAR_START_HOUR),
		CALENDAR_END_HOUR - 1,
	);
	const fields = zonedDateFields(day, userTimeZone());
	fields.setUTCHours(hour, 0, 0, 0);
	return dateFromZonedFields(fields, userTimeZone());
}

export function monthGridDates(month: Date): Date[] {
	const first = startOfMonth(month);
	const gridStart = addDays(first, -zonedDateFields(first, userTimeZone()).getUTCDay());
	return Array.from({ length: 42 }, (_, index) => addDays(gridStart, index));
}

export function startOfWeek(value: Date): Date {
	return addDays(startOfDay(value), -zonedDateFields(value, userTimeZone()).getUTCDay());
}

export function dateKey(value: Date): string {
	return zonedDateFields(value, userTimeZone()).toISOString().slice(0, 10);
}

export function formatLocalDateTime(value: Date): string {
	return formatUserDateTimeLocal(value);
}

export function eventEndAfterMinutes(start: string, minutes: number): string {
	const startDate = parseUserDateTimeLocal(start);
	if (!startDate) return "";
	return formatLocalDateTime(new Date(startDate.getTime() + minutes * 60_000));
}

export function currentTimePosition(value: Date): number {
	const fields = zonedDateFields(value, userTimeZone());
	return (
		(((fields.getUTCHours() - CALENDAR_START_HOUR) * 60 + fields.getUTCMinutes() + fields.getUTCSeconds() / 60) *
			CALENDAR_HOUR_HEIGHT) /
		60
	);
}

export function formatHour(hour: number): string {
	return isolateDirection(new Date(2026, 0, 1, hour).toLocaleTimeString(currentLocale(), { hour: "numeric" }));
}

export function formatEventTime(value: Date): string {
	const minutes = zonedDateFields(value, userTimeZone()).getUTCMinutes();
	return formatCalendarTime(value, { hour: "numeric", minute: minutes ? "2-digit" : undefined });
}

export function formatEventRange(event: CalendarEvent): string {
	const start = new Date(event.startsAt);
	const end = new Date(event.endsAt);
	return isolateDirection(`${formatEventTime(start)} – ${formatEventTime(end)}`);
}

export function groupUpcomingEvents(events: CalendarEvent[], today: Date): EventGroup[] {
	const todayStart = startOfDay(today);
	const todayKey = dateKey(todayStart);
	const tomorrowKey = dateKey(addDays(todayStart, 1));
	const groups: EventGroup[] = [];

	for (const event of events) {
		const start = new Date(event.startsAt);
		const key = dateKey(start);
		if (key < todayKey) continue;
		const lastGroup = groups[groups.length - 1];
		if (lastGroup?.key === key) {
			lastGroup.events.push(event);
			continue;
		}
		const label =
			key === todayKey
				? "Today"
				: key === tomorrowKey
					? "Tomorrow"
					: formatCalendarTime(start, { month: "short", day: "numeric", year: "numeric" });
		groups.push({ key, label, events: [event] });
	}

	return groups;
}

/**
 * Each day's events, in the order of `events`: an event is on every day it overlaps. The events are read once, not
 * once per day.
 */
export function eventsByDay(events: CalendarEvent[], days: Date[]): CalendarEvent[][] {
	const spans = events.map((event) => ({ event, start: Date.parse(event.startsAt), end: Date.parse(event.endsAt) }));
	return days.map((day) => {
		const from = day.getTime();
		const to = addDays(day, 1).getTime();
		return spans.filter((span) => span.start < to && span.end > from).map((span) => span.event);
	});
}

export function takeUpcomingGroups(groups: EventGroup[], count: number): EventGroup[] {
	const visible: EventGroup[] = [];
	let remaining = count;
	for (const group of groups) {
		if (remaining <= 0) break;
		const events = group.events.slice(0, remaining);
		if (events.length) visible.push({ ...group, events });
		remaining -= events.length;
	}
	return visible;
}

export function eventPosition(event: CalendarEvent, day: Date): { top: number; height: number } | null {
	const start = new Date(event.startsAt);
	const end = new Date(event.endsAt);
	const dayStart = startOfDay(day);
	const dayEnd = addDays(dayStart, 1);
	if (start >= dayEnd || end <= dayStart) return null;
	const startFields = zonedDateFields(start, userTimeZone());
	const endFields = zonedDateFields(end, userTimeZone());
	const startMinutes =
		start <= dayStart
			? 0
			: startFields.getUTCHours() * 60 + startFields.getUTCMinutes() + startFields.getUTCSeconds() / 60;
	const endMinutes =
		end >= dayEnd ? 24 * 60 : endFields.getUTCHours() * 60 + endFields.getUTCMinutes() + endFields.getUTCSeconds() / 60;
	// A repeated hour can put the end above the start on this wall-clock grid.
	const heightMinutes = endMinutes > startMinutes ? endMinutes - startMinutes : 15;
	return {
		top: ((startMinutes - CALENDAR_START_HOUR * 60) * CALENDAR_HOUR_HEIGHT) / 60,
		height: (heightMinutes * CALENDAR_HOUR_HEIGHT) / 60,
	};
}

export function dropStartForPosition(day: Date, pixelsFromTop: number): Date {
	const minutes = Math.max(
		0,
		Math.min(24 * 60 - 15, Math.round((pixelsFromTop * 60) / CALENDAR_HOUR_HEIGHT / 15) * 15),
	);
	const fields = zonedDateFields(startOfDay(day), userTimeZone());
	fields.setUTCMinutes(minutes);
	return dateFromZonedFields(fields, userTimeZone());
}

export function resizeEventTimes(
	event: CalendarEvent,
	day: Date,
	edge: EventResizeEdge,
	pixelsFromTop: number,
): { startsAt: Date; endsAt: Date } {
	const minimum = edge === "start" ? 0 : 15;
	const maximum = edge === "start" ? 24 * 60 - 15 : 24 * 60;
	const minutes = Math.max(
		minimum,
		Math.min(maximum, Math.round((pixelsFromTop * 60) / CALENDAR_HOUR_HEIGHT / 15) * 15),
	);
	const fields = zonedDateFields(startOfDay(day), userTimeZone());
	fields.setUTCMinutes(minutes);
	const boundary = dateFromZonedFields(fields, userTimeZone());
	const startsAt = new Date(event.startsAt);
	const endsAt = new Date(event.endsAt);
	if (edge === "start") {
		return { startsAt: new Date(Math.min(boundary.getTime(), endsAt.getTime() - 15 * 60_000)), endsAt };
	}
	return { startsAt, endsAt: new Date(Math.max(boundary.getTime(), startsAt.getTime() + 15 * 60_000)) };
}
