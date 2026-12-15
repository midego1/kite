"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useStaleCommandCenterCards } from "@/components/command-center/use-card-query";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { RouteLoadingBarPortal } from "@/components/route-loading-bar-portal";
import { CalendarPanels } from "../calendar-panels";
import { CalendarToolbar } from "./calendar-toolbar";
import { EventEditor } from "./event-editor";
import { MonthView } from "./month-view";
import { CalendarSubscribeDialog } from "./subscribe-dialog";
import { TimeGrid } from "./time-grid";
import type { CalendarView } from "./types";
import { useCalendarEvents } from "./use-calendar-events";
import { useEventEditor } from "./use-event-editor";
import { useEventGestures } from "./use-event-gestures";
import { useCalendarUrlActions } from "./use-url-actions";
import { addDays, findEventForUrl, startOfDay, startOfWeek } from "./utils";

/** The time now, a minute at a time: past events, today and the line marking now follow it. */
function useCurrentMinute(): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const interval = window.setInterval(() => setNow(Date.now()), 60_000);
		return () => window.clearInterval(interval);
	}, []);
	return now;
}

export default function CalendarPage() {
	// Events changed here show in the command center's Today card the next time it appears.
	useStaleCommandCenterCards();
	const currentTime = useCurrentMinute();
	const [visibleDate, setVisibleDate] = useState(() => new Date());
	const [view, setView] = useState<CalendarView>("week");
	const [subscribeOpen, setSubscribeOpen] = useState(false);
	// Saves and deletes still out, which can overlap and outlive the editor.
	const [writes, setWrites] = useState(0);
	const router = useRouter();
	const eventFromUrl = useSearchParams().get("event");
	const openedEventFromUrl = useRef<string | null>(null);
	const { selectedMailbox } = useSelectedMailbox();

	const todayTime = startOfDay(new Date(currentTime)).getTime();
	const today = useMemo(() => new Date(todayTime), [todayTime]);
	const days = useMemo(
		() =>
			view === "day"
				? [startOfDay(visibleDate)]
				: Array.from({ length: 7 }, (_, index) => addDays(startOfWeek(visibleDate), index)),
		[view, visibleDate],
	);
	const { events, storedRows, loading, reload, showTimes } = useCalendarEvents(today, visibleDate);
	const { store, gestures, saving } = useEventGestures({
		sender: selectedMailbox,
		showTimes,
		reload,
		writing: writes > 0,
	});
	const busy = saving || writes > 0;
	const { session, openNew, openEvent, dismiss } = useEventEditor(visibleDate);

	const urlActionPending = useCalendarUrlActions(setVisibleDate, openNew);
	useEffect(() => {
		if (!eventFromUrl) openedEventFromUrl.current = null;
		if (!eventFromUrl || openedEventFromUrl.current === eventFromUrl || urlActionPending || loading) return;
		const event = findEventForUrl(events, eventFromUrl, visibleDate, storedRows.current);
		if (!event) return;
		openedEventFromUrl.current = eventFromUrl;
		openEvent(event);
		// Drop the param so picking the same event again re-opens it.
		router.replace("/calendar");
		// Only a new link, or the events it waits for, should act.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [events, eventFromUrl, urlActionPending, loading]);

	const addNow = useCallback(() => openNew(), [openNew]);
	const subscribe = useCallback(() => setSubscribeOpen(true), []);
	const showDay = useCallback((day: Date) => {
		setVisibleDate(day);
		setView("day");
	}, []);

	return (
		<CalendarPanels
			events={events}
			onSelect={openEvent}
			header={
				<CalendarToolbar
					view={view}
					visibleDate={visibleDate}
					today={today}
					busy={busy}
					onDate={setVisibleDate}
					onView={setView}
					onSubscribe={subscribe}
					onNew={addNow}
				/>
			}
		>
			<h1 className="sr-only">Calendar</h1>
			{loading && <RouteLoadingBarPortal />}
			<section aria-busy={loading} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
				<div className="min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain">
					{view === "month" ? (
						<MonthView
							date={visibleDate}
							today={today}
							events={events}
							onEdit={openEvent}
							onAdd={openNew}
							onShowDay={showDay}
						/>
					) : (
						<TimeGrid
							view={view}
							days={days}
							today={today}
							events={events}
							currentTime={currentTime}
							busy={busy}
							store={store}
							gestures={gestures}
							onAdd={openNew}
							onEdit={openEvent}
						/>
					)}
				</div>
			</section>

			{session && (
				<EventEditor
					session={session}
					sender={selectedMailbox}
					busy={busy}
					onWriting={(change) => setWrites((count) => Math.max(0, count + change))}
					onChanged={reload}
					onDismissed={dismiss}
				/>
			)}
			<CalendarSubscribeDialog open={subscribeOpen} onOpenChange={setSubscribeOpen} />
		</CalendarPanels>
	);
}
