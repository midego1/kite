"use client";

import { useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import clsx from "clsx";
import { ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { addMonths, dateKey, formatCalendarTime, monthGridDates, startOfMonth } from "./utils";

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const STEP_CLASS =
	"cal-tool flex h-8 w-8 items-center justify-center rounded-lg text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900 pointer-coarse:h-11 pointer-coarse:w-11";

type Props = { visibleDate: Date; today: Date; onChoose: (day: Date) => void };

/** The month in the header, which opens a small calendar to jump to a date. */
export function MonthPicker({ visibleDate, today, onChoose }: Props) {
	const [open, setOpen] = useState(false);
	const [month, setMonth] = useState(visibleDate);
	const chosen = useRef<HTMLButtonElement>(null);
	return (
		<Popover.Root
			open={open}
			onOpenChange={(next) => {
				if (next) setMonth(startOfMonth(visibleDate));
				setOpen(next);
			}}
		>
			<Popover.Trigger asChild>
				<button
					type="button"
					className="cal-month-title flex items-center gap-1.5 whitespace-nowrap rounded-lg px-1.5 py-1 text-base font-medium text-neutral-900 hover:bg-neutral-100"
				>
					{formatCalendarTime(visibleDate, { month: "long", year: "numeric" })}
					<ChevronDown className="h-4 w-4 text-neutral-500" />
				</button>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content
					align="start"
					sideOffset={12}
					collisionPadding={12}
					aria-label="Choose a calendar date"
					data-area="calendar"
					// The keyboard starts on the date that is shown.
					onOpenAutoFocus={(event) => {
						if (!chosen.current) return;
						event.preventDefault();
						chosen.current.focus();
					}}
					className="cal-picker ui-menu z-50 w-[448px] max-w-[calc(100vw-24px)] rounded-xl border border-neutral-200 bg-white p-4 shadow-lg"
				>
					<div className="mb-4 flex items-center justify-between gap-3">
						<h2 className="text-base font-semibold text-neutral-900">
							{formatCalendarTime(month, { month: "long", year: "numeric" })}
						</h2>
						<div className="flex items-center gap-2">
							<button
								type="button"
								aria-label="Previous month"
								onClick={() => setMonth(addMonths(month, -1))}
								className={STEP_CLASS}
							>
								<ChevronLeft className="h-4 w-4 rtl:-scale-x-100" />
							</button>
							<button
								type="button"
								aria-label="Next month"
								onClick={() => setMonth(addMonths(month, 1))}
								className={STEP_CLASS}
							>
								<ChevronRight className="h-4 w-4 rtl:-scale-x-100" />
							</button>
						</div>
					</div>
					<div className="grid grid-cols-7">
						{WEEKDAY_NAMES.map((weekday) => (
							<span
								key={weekday}
								aria-label={weekday}
								className="cal-weekday flex h-10 items-center justify-center text-sm font-medium text-neutral-500"
							>
								{weekday[0]}
							</span>
						))}
						{monthGridDates(month).map((day) => {
							const key = dateKey(day);
							const selected = key === dateKey(visibleDate);
							const isToday = key === dateKey(today);
							const outsideMonth = key.slice(0, 7) !== dateKey(month).slice(0, 7);
							return (
								<button
									key={key}
									ref={selected ? chosen : undefined}
									type="button"
									aria-label={formatCalendarTime(day, {
										weekday: "long",
										month: "long",
										day: "numeric",
										year: "numeric",
									})}
									aria-pressed={selected}
									data-today={isToday || undefined}
									data-outside={outsideMonth || undefined}
									onClick={() => {
										onChoose(day);
										setOpen(false);
									}}
									className={clsx(
										"cal-picker-day mx-auto my-0.5 flex h-11 w-11 items-center justify-center rounded-full text-base font-medium hover:bg-neutral-200/80",
										selected
											? "bg-blue-600 text-white hover:bg-blue-600"
											: isToday
												? "bg-neutral-200 text-neutral-900"
												: outsideMonth
													? "text-neutral-400"
													: "text-neutral-900",
									)}
								>
									{formatCalendarTime(day, { day: "numeric" })}
								</button>
							);
						})}
					</div>
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
