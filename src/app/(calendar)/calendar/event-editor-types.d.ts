import type { EventEditorSession, EventForm, EventSender } from "./event-form-types";

export type EventEditorProps = {
	session: EventEditorSession;
	sender: EventSender | null;
	/** A drag or resize is still being saved. */
	busy: boolean;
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
