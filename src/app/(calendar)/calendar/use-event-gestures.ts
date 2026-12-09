"use client";

import { useLayoutEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import { authFetch } from "@/lib/auth/client";
import type { EventSender } from "./event-form-types";
import { timeChangeSave } from "./event-form-utils";
import { createGestureStore } from "./gesture-store";
import type { EventGestures } from "./gesture-types";
import type { CalendarEvent, EventResizeSession } from "./types";
import { dateKey, dropStartForPosition, resizeEventTimes } from "./utils";

const SAVE_ERROR = "Could not update the event time. Please try again.";

type Options = {
	sender: EventSender | null;
	showTimes: (id: string, startsAt: Date, endsAt: Date) => () => void;
	reload: () => void;
	/** The editor is saving or deleting, so nothing is resized meanwhile. */
	writing: boolean;
};

/** Dragging an event to another time or day, and resizing it by its top or bottom edge, in the week and day grids. */
export function useEventGestures(options: Options) {
	const [store] = useState(createGestureStore);
	const [saving, setSaving] = useState(false);
	const latest = useRef({ ...options, saving });
	useLayoutEffect(() => {
		latest.current = { ...options, saving };
	});

	const [gestures] = useState<EventGestures>(() => {
		let dragOffset = 0;
		let resize: EventResizeSession | null = null;

		async function saveTimes(event: CalendarEvent, startsAt: Date, endsAt: Date) {
			if (
				startsAt.getTime() === new Date(event.startsAt).getTime() &&
				endsAt.getTime() === new Date(event.endsAt).getTime()
			) {
				store.clear();
				return;
			}
			setSaving(true);
			// Non-recurring events move in place right away; the refetch below confirms.
			const restore = event.repeat === "none" ? latest.current.showTimes(event.id, startsAt, endsAt) : null;
			let saved = false;
			try {
				const save = timeChangeSave(event, startsAt, endsAt, latest.current.sender);
				if ("error" in save) {
					toast.error(save.error);
					return;
				}
				const response = await authFetch(`/api/calendar/events/${event.id}`, {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(save.body),
				});
				if (!response.ok) {
					toast.error(SAVE_ERROR);
					return;
				}
				saved = true;
				latest.current.reload();
			} catch {
				toast.error(SAVE_ERROR);
			} finally {
				if (!saved) restore?.();
				store.clear();
				setSaving(false);
			}
		}

		function dropStart(dragEvent: { clientY: number; currentTarget: Element }, day: Date) {
			return dropStartForPosition(
				day,
				dragEvent.clientY - dragEvent.currentTarget.getBoundingClientRect().top - dragOffset,
			);
		}

		const droppedEnd = (event: CalendarEvent, start: Date) =>
			new Date(start.getTime() + new Date(event.endsAt).getTime() - new Date(event.startsAt).getTime());

		return {
			onDragStart(dragEvent, event) {
				dragOffset = dragEvent.clientY - dragEvent.currentTarget.getBoundingClientRect().top;
				dragEvent.dataTransfer.setData("text/plain", event.id);
				dragEvent.dataTransfer.effectAllowed = "move";
				store.set({ dragged: event });
			},
			onDragEnd() {
				store.set({ dragged: null, preview: null });
			},
			onColumnDragOver(dragEvent, day) {
				const { dragged, preview } = store.get();
				if (!dragged) return;
				dragEvent.preventDefault();
				dragEvent.dataTransfer.dropEffect = "move";
				const start = dropStart(dragEvent, day);
				if (
					preview?.eventId === dragged.id &&
					preview.startsAt.getTime() === start.getTime() &&
					dateKey(preview.day) === dateKey(day)
				)
					return;
				store.set({ preview: { eventId: dragged.id, day, startsAt: start, endsAt: droppedEnd(dragged, start) } });
			},
			onColumnDrop(dragEvent, day) {
				dragEvent.preventDefault();
				const { dragged } = store.get();
				if (!dragged) return;
				const start = dropStart(dragEvent, day);
				void saveTimes(dragged, start, droppedEnd(dragged, start));
			},
			onResizeStart(pointerEvent, event, day, edge) {
				if (latest.current.saving || latest.current.writing) return;
				const column = pointerEvent.currentTarget.parentElement;
				if (!column) return;
				pointerEvent.preventDefault();
				pointerEvent.stopPropagation();
				pointerEvent.currentTarget.setPointerCapture(pointerEvent.pointerId);
				resize = {
					event,
					day,
					edge,
					columnTop: column.getBoundingClientRect().top,
					pointerY: pointerEvent.clientY,
					moved: false,
				};
				store.set({
					resizing: event,
					preview: { eventId: event.id, day, startsAt: new Date(event.startsAt), endsAt: new Date(event.endsAt) },
				});
			},
			onResizeMove(pointerEvent) {
				if (!resize) return;
				if (Math.abs(pointerEvent.clientY - resize.pointerY) < 3) return;
				resize.moved = true;
				const times = resizeEventTimes(resize.event, resize.day, resize.edge, pointerEvent.clientY - resize.columnTop);
				// Times snap to 15 minutes, so most pointer moves change nothing.
				const { preview } = store.get();
				if (
					preview &&
					preview.startsAt.getTime() === times.startsAt.getTime() &&
					preview.endsAt.getTime() === times.endsAt.getTime()
				)
					return;
				store.set({
					preview: { eventId: resize.event.id, day: resize.day, startsAt: times.startsAt, endsAt: times.endsAt },
				});
			},
			onResizeEnd(pointerEvent) {
				const session = resize;
				if (!session) return;
				pointerEvent.preventDefault();
				pointerEvent.stopPropagation();
				resize = null;
				if (!session.moved) {
					store.set({ resizing: null, preview: null });
					return;
				}
				const times = resizeEventTimes(
					session.event,
					session.day,
					session.edge,
					pointerEvent.clientY - session.columnTop,
				);
				void saveTimes(session.event, times.startsAt, times.endsAt);
			},
			onResizeCancel() {
				resize = null;
				store.set({ resizing: null, preview: null });
			},
		};
	});

	return { store, gestures, saving };
}
