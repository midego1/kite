import type { EventEditorSession, EventForm, EventSender } from "./event-form-types";

export type EventEditorProps = {
	session: EventEditorSession;
	sender: EventSender | null;
	/** Something is still being saved or deleted, here or by a drag. */
	busy: boolean;
	/** A save or delete began or ended. It runs on after the dialog is closed, so the page keeps this. */
	onWriting: (writing: boolean) => void;
	/** The event was saved or deleted. */
	onChanged: () => void;
	/** The closing animation ended. */
	onDismissed: (key: number) => void;
};

export type EventFieldsChange = (change: Partial<EventForm>) => void;

export type EventScheduleProps = Pick<EventForm, "startsAt" | "endsAt" | "repeat" | "repeatDays"> & {
	onChange: EventFieldsChange;
};

export type EventDetailsProps = Pick<EventForm, "guests" | "location" | "description" | "color"> & {
	onChange: EventFieldsChange;
};
