import type { CalendarRepeat } from "@/lib/calendar/types";

export type CalendarEventInput = {
	/** POST: the client's own id for the new event (B9), so a retried create never makes a second one. */
	id?: unknown;
	/** PATCH: the client's own id for the row a split or a moved occurrence writes. */
	newId?: unknown;
	/** PATCH and DELETE on an occurrence id: `occurrence` changes or removes only that one time of the series. */
	scope?: "occurrence" | "following";
	title: string;
	description?: string;
	location?: string;
	attendees?: string[];
	color?: string;
	repeat?: CalendarRepeat;
	repeatDays?: number[];
	repeatAnchorDay?: number;
	timeZone?: string;
	effectiveFrom?: string;
	moveOccurrenceToPast?: boolean;
	startsAt: string;
	endsAt: string;
	mailboxId?: string | null;
	from?: string;
};
