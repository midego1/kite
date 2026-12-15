import type { EventEditorSession, EventForm, EventSender } from "./event-form-types";

export type EventEditorProps = {
	session: EventEditorSession;
	sender: EventSender | null;
	/** Something is still being saved or deleted, here or by a drag. */
	busy: boolean;
	/**
	 * A save or delete began (1) or ended (-1). Writes overlap and outlive the dialog, which unmounts when it closes, so
	 * the page keeps the count.
	 */
	onWriting: (change: 1 | -1) => void;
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
