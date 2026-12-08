"use client";

import { memo, useState } from "react";
import clsx from "clsx";
import { Clock3, Repeat2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import type { CalendarRepeat } from "@/lib/calendar/types";
import { parseUserDateTimeLocal } from "@/lib/time/utils";
import type { EventScheduleProps } from "./event-editor-types";
import { EVENT_FIELD_CLASS } from "./event-field-utils";
import { eventEndAfterMinutes, WEEKDAY_OPTIONS } from "./utils";

const DURATIONS = [
	{ label: "15 mins", minutes: 15 },
	{ label: "30 mins", minutes: 30 },
	{ label: "1 hour", minutes: 60 },
	{ label: "1 day", minutes: 1440 },
] as const;

const LABEL_CLASS = "pointer-events-none absolute start-2 top-1/2 z-10 -translate-y-1/2 font-medium text-neutral-500";

/** When an event is: from and to, with quick lengths, and how it repeats. */
export const EventScheduleFields = memo(function EventScheduleFields({
	startsAt,
	endsAt,
	repeat,
	repeatDays,
	onChange,
}: EventScheduleProps) {
	const [durationsOpen, setDurationsOpen] = useState(false);
	return (
		<>
			<div className="grid grid-cols-[24px_minmax(0,1fr)] items-start gap-3">
				<Clock3 aria-hidden="true" className="mt-2 h-5 w-5 text-neutral-600" />
				<div
					className="min-w-0"
					onBlur={(event) => {
						if (!event.currentTarget.contains(event.relatedTarget)) setDurationsOpen(false);
					}}
				>
					<div className="grid gap-1 sm:grid-cols-[minmax(0,1fr)_1px_minmax(0,1fr)] sm:gap-2">
						<label className="relative block min-w-0 text-sm">
							<span className={LABEL_CLASS}>From</span>
							<Input
								type="datetime-local"
								value={startsAt}
								onFocus={() => setDurationsOpen(true)}
								onChange={(event) => onChange({ startsAt: event.target.value })}
								aria-label="From date and time"
								className={`${EVENT_FIELD_CLASS} cal-when ps-14 rtl:[&::-webkit-calendar-picker-indicator]:hidden`}
							/>
						</label>
						<div aria-hidden="true" className="cal-rule h-px w-full self-center bg-neutral-200 sm:h-6 sm:w-px" />
						<label className="relative block min-w-0 text-sm">
							<span className={LABEL_CLASS}>To</span>
							<Input
								type="datetime-local"
								value={endsAt}
								onFocus={() => setDurationsOpen(true)}
								onChange={(event) => onChange({ endsAt: event.target.value })}
								aria-label="To date and time"
								className={`${EVENT_FIELD_CLASS} cal-when ps-14 rtl:[&::-webkit-calendar-picker-indicator]:hidden`}
							/>
						</label>
					</div>
					{durationsOpen && (
						<div className="flex flex-wrap gap-1 pt-1" aria-label="Set event duration">
							{DURATIONS.map((preset) => (
								<Button
									key={preset.minutes}
									type="button"
									variant="ghost"
									disabled={!parseUserDateTimeLocal(startsAt)}
									onClick={() => {
										onChange({ endsAt: eventEndAfterMinutes(startsAt, preset.minutes) });
										setDurationsOpen(false);
									}}
									className="h-7 rounded-full px-2 text-xs text-neutral-600 hover:bg-neutral-100"
								>
									{preset.label}
								</Button>
							))}
						</div>
					)}
				</div>
			</div>
			<div className="grid grid-cols-[24px_minmax(0,1fr)] items-start gap-3">
				<Repeat2 aria-hidden="true" className="mt-2 h-5 w-5 text-neutral-600" />
				<div className="min-w-0">
					<div className="relative">
						<Select
							value={repeat}
							onChange={(event) => onChange({ repeat: event.target.value as CalendarRepeat })}
							aria-label="Repeat"
							containerClassName="h-9 w-full border-transparent hover:bg-neutral-50"
							className="text-sm text-neutral-700"
						>
							<option value="none">Does not repeat</option>
							<option value="daily">Daily</option>
							<option value="weekly">Weekly</option>
							<option value="monthly">Monthly</option>
							<option value="weekdays">Weekdays</option>
						</Select>
					</div>
					{repeat === "weekdays" && (
						<div role="group" aria-label="Repeat on weekdays" className="flex flex-wrap gap-1.5 px-2 pt-1">
							{WEEKDAY_OPTIONS.map((day) => (
								<button
									key={day.value}
									type="button"
									aria-label={`Repeat on ${day.label}`}
									aria-pressed={repeatDays.includes(day.value)}
									onClick={() =>
										onChange({
											repeatDays: repeatDays.includes(day.value)
												? repeatDays.filter((value) => value !== day.value)
												: [...repeatDays, day.value].sort((a, b) => a - b),
										})
									}
									className={clsx(
										"ui-chip rounded-full px-2.5 py-1 text-xs font-medium",
										repeatDays.includes(day.value)
											? "bg-blue-600 text-white"
											: "bg-neutral-100 text-neutral-600 hover:bg-neutral-200",
									)}
								>
									{day.label}
								</button>
							))}
						</div>
					)}
				</div>
			</div>
		</>
	);
});
