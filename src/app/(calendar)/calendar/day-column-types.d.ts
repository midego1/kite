import type { EventGestures, GestureStore } from "./gesture-types";
import type { CalendarEvent } from "./types";

export type DayColumnProps = {
	day: Date;
	/** The events overlapping this day. */
	events: CalendarEvent[];
	currentTime: number;
	today: boolean;
	busy: boolean;
	store: GestureStore;
	gestures: EventGestures;
	onAdd: (day: Date, startAt: Date) => void;
	onEdit: (event: CalendarEvent) => void;
};
