"use client";

import { memo } from "react";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/use-t";
import type { CalendarToolbarProps } from "./calendar-toolbar-types";
import { CalendarHeaderMenu } from "./header-menu";
import { MonthPicker } from "./month-picker";
import { navigateCalendar } from "./utils";
import { CalendarViewSelect } from "./view-selector";

const STEP_CLASS =
	"cal-tool flex h-8 w-8 items-center justify-center rounded-lg text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900 pointer-coarse:h-11 pointer-coarse:w-11";

/** The calendar's own controls in the panel header: the month, stepping, Today, the view and New event. */
export const CalendarToolbar = memo(function CalendarToolbar({
	view,
	visibleDate,
	today,
	busy,
	onDate,
	onView,
	onSubscribe,
	onNew,
}: CalendarToolbarProps) {
	// The month is in the viewer's language, so a change of it draws this again.
	useT();
	const goToday = () => onDate(new Date());
	return (
		<>
			<div className="flex shrink-0 items-center gap-2">
				<div className="relative shrink-0">
					<MonthPicker visibleDate={visibleDate} today={today} onChoose={onDate} />
				</div>
			</div>
			<div className="flex shrink-0 items-center gap-1.5">
				<button
					type="button"
					aria-label={`Previous ${view}`}
					onClick={() => onDate(navigateCalendar(visibleDate, view, -1))}
					className={STEP_CLASS}
				>
					<ChevronLeft className="h-4 w-4 rtl:-scale-x-100" />
				</button>
				<button
					type="button"
					aria-label={`Next ${view}`}
					onClick={() => onDate(navigateCalendar(visibleDate, view, 1))}
					className={STEP_CLASS}
				>
					<ChevronRight className="h-4 w-4 rtl:-scale-x-100" />
				</button>
				<button
					type="button"
					onClick={goToday}
					className="cal-today h-8 rounded-lg border border-neutral-200 bg-white px-3 text-sm font-medium text-neutral-700 hover:bg-neutral-100 hover:text-neutral-900 @max-3xl:hidden"
				>
					Today
				</button>
				<CalendarHeaderMenu view={view} onView={onView} onToday={goToday} onSubscribe={onSubscribe} />
				<CalendarViewSelect value={view} onChange={onView} />
				{/* On phones, and whenever the header's own width is too narrow (a foldable's unfolded width next
					to the sidebar and the Drive views panel), an icon button so nothing is clipped or floats over the grid. */}
				<Button
					disabled={busy}
					onClick={onNew}
					className="ms-1 max-md:ms-0 max-md:h-8 max-md:w-8 max-md:px-0 max-md:pointer-coarse:h-11 max-md:pointer-coarse:w-11 @max-3xl:ms-0 @max-3xl:h-8 @max-3xl:w-8 @max-3xl:px-0 @max-3xl:pointer-coarse:h-11 @max-3xl:pointer-coarse:w-11"
				>
					<Plus className="h-4 w-4" />
					<span className="max-md:sr-only @max-3xl:sr-only">New event</span>
				</Button>
			</div>
		</>
	);
});
