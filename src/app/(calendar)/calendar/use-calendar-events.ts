"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import { authFetch } from "@/lib/auth/client";
import type { CalendarEvent } from "./types";
import { addDays, expandCalendarEvents, monthGridDates, userTimeZone } from "./utils";

const LOAD_ERROR = "Could not load calendar events.";

/**
 * The events around the visible month and the next 90 days (the upcoming list). Every change of the visible date asks
 * again; the same answer for the same range leaves `events` as it is, so nothing is expanded or drawn a second time.
 */
export function useCalendarEvents(today: Date, visibleDate: Date) {
	const [events, setEvents] = useState<CalendarEvent[]>([]);
	/** The rows as stored, for a link to a series with no occurrence in the loaded range. */
	const storedRows = useRef<CalendarEvent[]>([]);
	const shown = useRef("");
	const eventsRef = useRef(events);
	useLayoutEffect(() => {
		eventsRef.current = events;
	}, [events]);
	const [loadedKey, setLoadedKey] = useState<string | null>(null);
	const [version, setVersion] = useState(0);
	const key = `${today.getTime()}|${visibleDate.getTime()}|${version}`;

	useEffect(() => {
		let active = true;
		const grid = monthGridDates(visibleDate);
		const start = new Date(Math.min(today.getTime(), grid[0].getTime()));
		const end = new Date(Math.max(addDays(today, 90).getTime(), addDays(grid[41], 1).getTime()));
		void authFetch(`/api/calendar/events?start=${start.toISOString()}&end=${end.toISOString()}`)
			.then((response) => {
				if (!response.ok) throw new Error(LOAD_ERROR);
				return response.text();
			})
			.then((text) => {
				if (!active) return;
				const answer = `${start.getTime()}|${end.getTime()}|${userTimeZone()}|${text}`;
				if (shown.current === answer) return;
				const data = JSON.parse(text) as { events?: CalendarEvent[] };
				setEvents(expandCalendarEvents((storedRows.current = data.events ?? []), start, end));
				shown.current = answer;
			})
			.catch(() => {
				if (active) toast.error(LOAD_ERROR);
			})
			.finally(() => {
				if (active) setLoadedKey(key);
			});
		return () => {
			active = false;
		};
	}, [today, visibleDate, key]);

	const reload = useCallback(() => setVersion((current) => current + 1), []);

	/** Moves an event on screen before the server has answered. The returned function puts the list back. */
	const showTimes = useCallback((id: string, startsAt: Date, endsAt: Date) => {
		const previous = eventsRef.current;
		shown.current = "";
		setEvents((current) =>
			current.map((item) =>
				item.id === id ? { ...item, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() } : item,
			),
		);
		return () => {
			shown.current = "";
			setEvents(previous);
		};
	}, []);

	return { events, storedRows, loading: loadedKey !== key, reload, showTimes };
}
