"use client";

import { useSyncExternalStore } from "react";
import { normalizeCalendarColor } from "@/lib/calendar/colors";
import type { GestureStore } from "./gesture-types";
import { EVENT_COLOR_CLASSES, eventPosition, formatEventRange, PAST_EVENT_COLOR_CLASSES } from "./utils";

/** Where a dragged or resized event would land, in the one column that holds it. */
export function DayDragPreview({ store, day, currentTime }: { store: GestureStore; day: Date; currentTime: number }) {
	const state = useSyncExternalStore(
		store.subscribe,
		() => {
			const current = store.get();
			return current.preview?.day.getTime() === day.getTime() ? current : null;
		},
		() => null,
	);
	const moving = state?.dragged ?? state?.resizing;
	if (!state?.preview || !moving) return null;
	const event = {
		...moving,
		startsAt: state.preview.startsAt.toISOString(),
		endsAt: state.preview.endsAt.toISOString(),
	};
	const position = eventPosition(event, day);
	if (!position) return null;
	const color = normalizeCalendarColor(event.color);
	const past = new Date(event.endsAt).getTime() <= currentTime;
	return (
		<div
			data-drag-preview
			data-past={past || undefined}
			className={`cal-event cal-preview pointer-events-none absolute start-1 end-1 z-20 rounded-lg border-2 border-dashed border-white ${past ? PAST_EVENT_COLOR_CLASSES[color] : EVENT_COLOR_CLASSES[color]}`}
			style={{ top: position.top, height: position.height, ["--event" as string]: color }}
		>
			<span className="cal-preview-time absolute start-1 top-0 z-10 whitespace-nowrap rounded bg-neutral-900 px-1.5 py-0.5 text-[10px] font-medium text-white">
				{formatEventRange(event)}
			</span>
			{position.height >= 50 && (
				<span className="block truncate px-2 pt-6 text-[12px] font-semibold">{event.title}</span>
			)}
		</div>
	);
}
