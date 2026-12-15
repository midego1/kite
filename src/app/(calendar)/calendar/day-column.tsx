"use client";

import { memo, useSyncExternalStore } from "react";
import { DayDragPreview } from "./drag-preview";
import { DayEvents } from "./day-events";
import type { DayColumnProps } from "./day-column-types";
import { activeEventId } from "./gesture-store";
import { CALENDAR_HOUR_HEIGHT, currentTimePosition, dropStartForPosition, formatCalendarTime } from "./utils";

/** One day of the time grid: where to drop, where to add, the day's events and the line marking now. */
export const DayColumn = memo(function DayColumn({
	day,
	events,
	currentTime,
	today,
	busy,
	store,
	gestures,
	onAdd,
	onEdit,
}: DayColumnProps) {
	const active = useSyncExternalStore(
		store.subscribe,
		() => activeEventId(store.get()),
		() => null,
	);
	return (
		<div
			className="cal-column relative border-s border-neutral-100"
			data-today={today || undefined}
			onDragOver={(event) => gestures.onColumnDragOver(event, day)}
			onDrop={(event) => gestures.onColumnDrop(event, day)}
			style={{
				backgroundImage:
					"linear-gradient(to bottom, transparent calc(100% - 1px), var(--cal-line, var(--color-neutral-100)) calc(100% - 1px))",
				backgroundSize: `100% ${CALENDAR_HOUR_HEIGHT}px`,
			}}
		>
			<button
				type="button"
				aria-label={`Add event on ${formatCalendarTime(day, { dateStyle: "short" })}`}
				onClick={(event) => onAdd(day, dropStartForPosition(day, event.nativeEvent.offsetY))}
				className="absolute inset-0 z-0 cursor-crosshair"
			/>
			<DayEvents
				day={day}
				events={events}
				currentTime={currentTime}
				busy={busy}
				activeEventId={active}
				onEdit={onEdit}
				onDragStart={gestures.onDragStart}
				onDragEnd={gestures.onDragEnd}
				onResizeStart={gestures.onResizeStart}
				onResizeMove={gestures.onResizeMove}
				onResizeEnd={gestures.onResizeEnd}
				onResizeCancel={gestures.onResizeCancel}
			/>
			<DayDragPreview store={store} day={day} currentTime={currentTime} />
			{today && (
				<div
					aria-hidden="true"
					className="cal-now pointer-events-none absolute inset-x-0 z-30"
					style={{ top: currentTimePosition(new Date(currentTime)) }}
				>
					<div className="h-1 w-full bg-blue-600" />
					<div className="absolute -start-2.5 -top-2 h-5 w-5 rounded-full bg-blue-600" />
				</div>
			)}
		</div>
	);
});
