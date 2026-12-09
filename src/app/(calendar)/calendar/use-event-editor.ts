"use client";

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { EventEditorSession, EventForm } from "./event-form-types";
import { eventForm, newEventForm } from "./event-form-utils";
import type { CalendarEvent } from "./types";
import { defaultCalendarStart } from "./utils";

/** Which event the editor is open on. A new event starts on the shown date unless another day or time is given. */
export function useEventEditor(visibleDate: Date) {
	const [session, setSession] = useState<EventEditorSession | null>(null);
	const count = useRef(0);
	const date = useRef(visibleDate);
	useLayoutEffect(() => {
		date.current = visibleDate;
	}, [visibleDate]);

	const show = useCallback((editing: CalendarEvent | null, form: EventForm) => {
		setSession({ key: ++count.current, editing, form });
	}, []);
	const openNew = useCallback(
		(day: Date = date.current, startAt?: Date) =>
			show(null, newEventForm(startAt ? new Date(startAt) : defaultCalendarStart(day))),
		[show],
	);
	const openEvent = useCallback((event: CalendarEvent) => show(event, eventForm(event)), [show]);
	const dismiss = useCallback((key: number) => setSession((current) => (current?.key === key ? null : current)), []);

	return { session, openNew, openEvent, dismiss };
}
