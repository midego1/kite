import type { CalendarRepeat } from "@/lib/calendar/types";
import type { CalendarEvent } from "./types";

/** What the event editor holds. The times are `datetime-local` values in the user's time zone. */
export type EventForm = {
	title: string;
	color: string;
	repeat: CalendarRepeat;
	repeatDays: number[];
	startsAt: string;
	endsAt: string;
	/** Comma-separated addresses, as typed. */
	guests: string;
	location: string;
	description: string;
};

/** One opening of the editor: a new event, or the occurrence being edited. */
export type EventEditorSession = {
	/** Counts the openings, so each one starts from its own values. */
	key: number;
	editing: CalendarEvent | null;
	form: EventForm;
};

/** The mailbox whose address invitations are sent from. */
export type EventSender = {
	id: string;
	localPart: string;
	hostname: string;
	senderAddresses?: string[];
};

/** A save that can be sent, or why it cannot. */
export type EventSave = { body: Record<string, unknown> } | { error: string };
