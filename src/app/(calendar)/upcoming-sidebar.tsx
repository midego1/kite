"use client";

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import { useKeyChanged } from "@/hooks/use-synced-state";
import { authFetch } from "@/lib/auth/client";
import { useT } from "@/lib/i18n/use-t";
import { normalizeCalendarColor } from "@/lib/calendar/colors";
import type { CalendarEvent } from "./calendar/types";
import {
	addDays,
	expandCalendarEvents,
	formatEventRange,
	groupUpcomingEvents,
	startOfDay,
	takeUpcomingGroups,
	UPCOMING_BATCH_SIZE,
} from "./calendar/utils";
import type { UpcomingSidebarProps } from "./upcoming-sidebar-types";

/**
 * The next 90 days of events grouped by day, as the left column of the Calendar and Booking pages
 * (calendar-panels.tsx): loads itself unless the page passes its own events, and grows the list as it scrolls.
 */
export const UpcomingSidebar = memo(function UpcomingSidebar({ events, onSelect, refreshKey }: UpcomingSidebarProps) {
	const router = useRouter();
	// Its dates are in the viewer's language, so a change of it draws this again.
	const t = useT();
	const [loadedEvents, setLoadedEvents] = useState<CalendarEvent[]>([]);
	const [loadError, setLoadError] = useState(false);
	const [loaded, setLoaded] = useState(false);
	const [visibleCount, setVisibleCount] = useState(UPCOMING_BATCH_SIZE);
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const sentinelRef = useRef<HTMLDivElement | null>(null);
	const today = useMemo(() => startOfDay(new Date()), []);
	const shownEvents = events ?? loadedEvents;
	// `t` changes with the language, and the day labels with it.
	// eslint-disable-next-line react-hooks/exhaustive-deps
	const groups = useMemo(() => groupUpcomingEvents(shownEvents, today), [shownEvents, today, t]);
	const total = useMemo(() => groups.reduce((count, group) => count + group.events.length, 0), [groups]);
	const visibleGroups = useMemo(() => takeUpcomingGroups(groups, visibleCount), [groups, visibleCount]);

	useEffect(() => {
		if (events !== undefined) return;
		let active = true;
		const end = addDays(today, 90);
		void authFetch(`/api/calendar/events?start=${today.toISOString()}&end=${end.toISOString()}`)
			.then(async (response) => {
				if (!response.ok) throw new Error();
				return response.json() as Promise<{ events?: CalendarEvent[] }>;
			})
			.then((data) => {
				if (active) {
					setLoadedEvents(expandCalendarEvents(data.events ?? [], today, end));
					setLoadError(false);
					setLoaded(true);
				}
			})
			.catch(() => {
				if (active) setLoadError(true);
			});
		return () => {
			active = false;
		};
	}, [events, today, refreshKey]);

	if (useKeyChanged(shownEvents)) setVisibleCount(UPCOMING_BATCH_SIZE);

	useEffect(() => {
		if (visibleCount >= total || !scrollRef.current || !sentinelRef.current) return;
		const observer = new IntersectionObserver(
			([entry]) => {
				if (!entry?.isIntersecting) return;
				observer.disconnect();
				setVisibleCount((count) => Math.min(count + UPCOMING_BATCH_SIZE, total));
			},
			{ root: scrollRef.current, rootMargin: "0px 0px 100px 0px" },
		);
		observer.observe(sentinelRef.current);
		return () => observer.disconnect();
	}, [total, visibleCount]);

	const awaiting = events === undefined && !loaded && !loadError;
	const SKELETON = (
		<div className="space-y-6" aria-label="Loading upcoming events" aria-busy="true">
			{[0, 1].map((group) => (
				<div key={group} className="animate-pulse">
					<div className="mb-3 h-4 w-28 rounded bg-neutral-200" />
					<div className="space-y-3">
						{[0, 1, 2].map((row) => (
							<div key={row} className="flex items-start gap-3">
								<span className="mt-0.5 h-4 w-4 shrink-0 rounded-full bg-neutral-200" />
								<span className="min-w-0 flex-1 space-y-1.5">
									<span className="block h-3.5 w-3/4 rounded bg-neutral-200" />
									<span className="block h-3 w-1/2 rounded bg-neutral-100" />
								</span>
							</div>
						))}
					</div>
				</div>
			))}
		</div>
	);
	return (
		<div
			ref={scrollRef}
			className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 md:[scrollbar-gutter:stable]"
			data-upcoming-events
		>
			{awaiting ? (
				SKELETON
			) : groups.length === 0 ? (
				<p className="text-sm text-neutral-500">
					{loadError ? "Could not load upcoming events." : "No upcoming events."}
				</p>
			) : (
				visibleGroups.map((group) => (
					<section key={group.key} className="mb-6 last:mb-0">
						{/* The day label, like the sidebar's group labels ("Core", "Folders"). */}
						<h2 className="cal-day-label sticky -top-4 z-10 -mx-4 mb-1 bg-white px-4 py-2 text-xs font-medium text-neutral-500">
							{group.label}
						</h2>
						<div className="space-y-px">
							{group.events.map((event) => (
								<button
									key={event.id}
									type="button"
									data-status={event.status === "tentative" ? "tentative" : undefined}
									onClick={() =>
										onSelect ? onSelect(event) : router.push(`/calendar?event=${encodeURIComponent(event.id)}`)
									}
									className="cal-upcoming-row group -mx-2 flex w-[calc(100%+1rem)] items-start gap-3 rounded-lg px-2 py-1.5 text-start transition-colors hover:bg-neutral-100"
								>
									<span
										className={clsx(
											"cal-dot mt-1 h-3.5 w-3.5 shrink-0 rounded-full",
											event.status === "tentative"
												? "border-2 border-dashed border-neutral-500 bg-transparent"
												: "border-2 border-white ring-1 ring-neutral-200",
										)}
										style={
											event.status === "tentative"
												? undefined
												: { backgroundColor: normalizeCalendarColor(event.color) }
										}
									/>
									<span className="min-w-0">
										<span className="block truncate text-sm text-neutral-700 group-hover:text-neutral-900">
											{event.title}
										</span>
										<span className="block text-xs text-neutral-500">
											{formatEventRange(event)}
											{event.status === "tentative" && <span className="ms-1 italic">Tentative</span>}
										</span>
									</span>
								</button>
							))}
						</div>
					</section>
				))
			)}
			{visibleCount < total && <div ref={sentinelRef} aria-hidden="true" className="h-1" />}
		</div>
	);
});
