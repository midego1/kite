import type { DragEvent, PointerEvent as ReactPointerEvent } from "react";
import type { CalendarEvent, EventDragPreview, EventResizeEdge } from "./types";

export type GestureState = {
	dragged: CalendarEvent | null;
	resizing: CalendarEvent | null;
	preview: EventDragPreview | null;
};

export type GestureStore = {
	get: () => GestureState;
	subscribe: (listener: () => void) => () => void;
	set: (change: Partial<GestureState>) => void;
	clear: () => void;
};

/** The grid's drag and resize handlers; they never change identity, so a memoized column stays still. */
export type EventGestures = {
	onDragStart: (dragEvent: DragEvent<HTMLButtonElement>, event: CalendarEvent) => void;
	onDragEnd: () => void;
	onColumnDragOver: (dragEvent: DragEvent<HTMLDivElement>, day: Date) => void;
	onColumnDrop: (dragEvent: DragEvent<HTMLDivElement>, day: Date) => void;
	onResizeStart: (
		pointerEvent: ReactPointerEvent<HTMLButtonElement>,
		event: CalendarEvent,
		day: Date,
		edge: EventResizeEdge,
	) => void;
	onResizeMove: (pointerEvent: ReactPointerEvent<HTMLButtonElement>) => void;
	onResizeEnd: (pointerEvent: ReactPointerEvent<HTMLButtonElement>) => void;
	onResizeCancel: () => void;
};
