import type { EventGestures, GestureStore } from "./gesture-types";
import type { CalendarEvent, CalendarView } from "./types";

export type TimeGridProps = {
	view: CalendarView;
	days: Date[];
	today: Date;
	events: CalendarEvent[];
	currentTime: number;
	busy: boolean;
	store: GestureStore;
	gestures: EventGestures;
	onAdd: (day: Date, startAt: Date) => void;
	onEdit: (event: CalendarEvent) => void;
};
