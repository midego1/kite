"use client";

import { memo, useMemo } from "react";
import { useT } from "@/lib/i18n/use-t";
import { currentLocale } from "@/lib/i18n/translator";
import { DayColumn } from "./day-column";
import type { TimeGridProps } from "./time-grid-types";
import {
	CALENDAR_END_HOUR,
	CALENDAR_GRID_CLASSES,
	CALENDAR_HOUR_HEIGHT,
	CALENDAR_START_HOUR,
	dateKey,
	eventsByDay,
	formatCalendarTime,
	formatHour,
} from "./utils";

const HOURS = Array.from({ length: CALENDAR_END_HOUR - CALENDAR_START_HOUR }, (_, index) => index);

/** The hour labels down the side. */
const HourScale = memo(function HourScale() {
	return (
		<div className="relative">
			{HOURS.map((index) => (
				<span
					key={index}
					className={`cal-hour absolute end-3 text-xs text-neutral-700 ${index === 0 ? "" : "-translate-y-1/2"}`}
					style={{ top: index * CALENDAR_HOUR_HEIGHT }}
				>
					{index % 2 == 0 ? null : formatHour(CALENDAR_START_HOUR + index)}
				</span>
			))}
		</div>
	);
});

/** The week and day views: a column per day over 24 hours, with events to open, drag and resize. */
export const TimeGrid = memo(function TimeGrid({
	view,
	days,
	today,
	events,
	currentTime,
	busy,
	store,
	gestures,
	onAdd,
	onEdit,
}: TimeGridProps) {
	// A language switch draws the grid anew: its memoised labels (the hours, each day's events) have no prop for it.
	useT();
	const byDay = useMemo(() => eventsByDay(events, days), [events, days]);
	const columns = { gridTemplateColumns: `64px repeat(${days.length}, minmax(0, 1fr))` };
	const todayKey = dateKey(today);
	const nowKey = dateKey(new Date(currentTime));
	return (
		<div key={currentLocale()} className={CALENDAR_GRID_CLASSES[view]}>
			<div className="cal-grid-head sticky top-0 z-30 grid h-14 border-b border-neutral-200 bg-white" style={columns}>
				<div />
				{days.map((day) => {
					const key = dateKey(day);
					return (
						<div
							key={key}
							data-today={key === todayKey || undefined}
							className={`cal-day-head border-s border-neutral-100 px-3 py-2 text-xs ${key === todayKey ? "text-blue-700" : "text-neutral-700"}`}
						>
							{formatCalendarTime(day, { weekday: "short" })}
							<span className="text-2xl block font-medium">{formatCalendarTime(day, { day: "numeric" })}</span>
						</div>
					);
				})}
			</div>
			<div
				className="grid"
				style={{ ...columns, height: (CALENDAR_END_HOUR - CALENDAR_START_HOUR) * CALENDAR_HOUR_HEIGHT }}
			>
				<HourScale />
				{days.map((day, index) => {
					const key = dateKey(day);
					return (
						<DayColumn
							key={key}
							day={day}
							events={byDay[index]}
							currentTime={currentTime}
							today={key === nowKey}
							busy={busy}
							store={store}
							gestures={gestures}
							onAdd={onAdd}
							onEdit={onEdit}
						/>
					);
				})}
			</div>
		</div>
	);
});
