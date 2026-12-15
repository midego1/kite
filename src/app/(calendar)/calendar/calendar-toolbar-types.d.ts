import type { CalendarView } from "./types";

export type CalendarToolbarProps = {
	view: CalendarView;
	visibleDate: Date;
	today: Date;
	busy: boolean;
	onDate: (day: Date) => void;
	onView: (view: CalendarView) => void;
	onSubscribe: () => void;
	onNew: () => void;
};
