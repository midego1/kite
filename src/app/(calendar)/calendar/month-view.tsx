"use client";

import { memo } from "react";
import { Plus } from "lucide-react";
import { useT } from "@/lib/i18n/use-t";
import { normalizeCalendarColor } from "@/lib/calendar/colors";
import {
	dateKey,
	EVENT_COLOR_CLASSES,
	eventsByDay,
	formatCalendarTime,
	monthGridDates,
	TENTATIVE_EVENT_CLASSES,
} from "./utils";
import type { MonthViewProps } from "./month-view-types";

export const MonthView = memo(function MonthView({ date, today, events, onEdit, onAdd, onShowDay }: MonthViewProps) {
	// The dates are in the viewer's language, so a change of it draws them again.
	useT();
	// Not memoised: the days are midnights in the viewer's time zone, which can change under an open page.
	const days = monthGridDates(date);
	const byDay = eventsByDay(events, days).map((daily) =>
		daily.sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt)),
	);
	const month = dateKey(date).slice(0, 7);
	const todayKey = dateKey(today);
	return (
		<div aria-label="Monthly calendar" className="flex min-h-full min-w-140 flex-col">
			<div className="cal-grid-head sticky top-0 z-10 grid grid-cols-7 border-b border-neutral-200 bg-white">
				{days.slice(0, 7).map((day) => (
					<div key={dateKey(day)} className="cal-weekday px-3 py-2 text-center text-xs font-medium text-neutral-500">
						{formatCalendarTime(day, { weekday: "short" })}
					</div>
				))}
			</div>
			<div className="grid flex-1 grid-cols-7 grid-rows-6">
				{days.map((day, index) => {
					const key = dateKey(day);
					const daily = byDay[index];
					const isToday = key === todayKey;
					const outside = key.slice(0, 7) !== month;
					return (
						<section
							key={key}
							aria-label={formatCalendarTime(day, { dateStyle: "full" })}
							data-outside={outside || undefined}
							className={`cal-month-day min-h-28 min-w-0 border-b border-e border-neutral-100 p-1.5 ${outside ? "bg-neutral-50 text-neutral-400" : "bg-white"}`}
						>
							<div className="mb-1 flex items-center justify-between">
								<button
									type="button"
									onClick={() => onShowDay(day)}
									aria-label={`Show day ${key}`}
									aria-current={isToday ? "date" : undefined}
									className={`cal-date flex h-7 w-7 items-center justify-center rounded-full text-xs font-medium ${isToday ? "bg-blue-600 text-white" : "hover:bg-blue-100"}`}
								>
									{formatCalendarTime(day, { day: "numeric" })}
								</button>
								<button
									type="button"
									onClick={() => onAdd(day)}
									aria-label={`Add event on ${key}`}
									className="cal-add rounded p-1 text-neutral-500 hover:bg-blue-50 hover:text-blue-700"
								>
									<Plus size={12} aria-hidden="true" />
								</button>
							</div>
							<div className="space-y-1">
								{daily.slice(0, 3).map((event) => {
									const color = normalizeCalendarColor(event.color);
									return (
										<button
											key={`${event.id}:${event.startsAt}`}
											type="button"
											onClick={() => onEdit(event)}
											title={event.status === "tentative" ? `${event.title} (Tentative)` : event.title}
											data-status={event.status === "tentative" ? "tentative" : undefined}
											style={{ ["--event" as string]: color }}
											className={`cal-chip block w-full truncate rounded px-1.5 py-1 text-start text-xs ${EVENT_COLOR_CLASSES[color]} ${event.status === "tentative" ? TENTATIVE_EVENT_CLASSES : ""}`}
										>
											<span className="me-1 opacity-75">
												{formatCalendarTime(event.startsAt, { hour: "numeric", minute: "2-digit" })}
											</span>
											{event.title}
											{event.status === "tentative" && <span className="ms-1 text-[10px] italic">Tentative</span>}
										</button>
									);
								})}
								{daily.length > 3 && (
									<button
										type="button"
										onClick={() => onShowDay(day)}
										className="cal-more rounded px-1.5 py-1 text-xs text-blue-700 hover:bg-blue-50"
									>
										+{daily.length - 3} more
									</button>
								)}
							</div>
						</section>
					);
				})}
			</div>
		</div>
	);
});
