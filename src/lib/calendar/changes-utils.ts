/**
 * The calendar change log's pure rules (B9 of the macOS plan, migration 0118): the state an app keeps between
 * reads, when a state can no longer be answered, client ids for idempotent writes, and one page of changes.
 */

/** Change log rows read per page; `hasMore` asks the app to read again from the state it was given. */
export const CALENDAR_CHANGES_PAGE = 500;

/**
 * An id the client chose for an event it creates (or the new series of a split, or one moved occurrence): `evt_`
 * plus 21 to 36 characters, never an `@`, on which `parseCalendarOccurrenceId` splits an occurrence id.
 */
const CLIENT_EVENT_ID = /^evt_[A-Za-z0-9_-]{21,36}$/;

export function isClientEventId(value: unknown): value is string {
	return typeof value === "string" && CLIENT_EVENT_ID.test(value);
}

export type CalendarChangeState = { epoch: string; seq: number };

/** Where the log stands: the install epoch, the newest sequence number and the highest one pruned. */
export type CalendarChangeHead = { epoch: string; headSeq: number; prunedSeq: number };

const STATE = /^([0-9a-f]{16})-(0|[1-9]\d{0,15})$/;

export function formatCalendarState(epoch: string, seq: number): string {
	return `${epoch}-${seq}`;
}

/** The state an app sent back, or null when it is not one this server could have given out. */
export function parseCalendarState(value: string): CalendarChangeState | null {
	const match = STATE.exec(value);
	if (!match) return null;
	const seq = Number(match[2]);
	return Number.isSafeInteger(seq) ? { epoch: match[1]!, seq } : null;
}

/**
 * Whether the log still holds everything after `since`: not when it was given out before a restore (another epoch),
 * when rows after it were pruned, or when it is ahead of the log (a database rolled back underneath it).
 */
export function canCalculateChanges(since: CalendarChangeState, head: CalendarChangeHead): boolean {
	return since.epoch === head.epoch && since.seq >= head.prunedSeq && since.seq <= head.headSeq;
}

export type CalendarChangeRow = { seq: number; eventId: string };

/**
 * One page of the log, read `limit + 1` rows deep and only up to `headSeq`, the newest row when the read began: the
 * events it touched, each once, and the sequence number the next read starts after. A page that is not full moves
 * the state to `headSeq`, so a user whose calendar is quiet keeps a state other users' changes carry forward and
 * never falls behind the pruning. Whether an event changed or went away is decided by reading it now, not by the
 * log's kinds, so a page never answers a row that a later change in the same page removed.
 */
export function planChangesPage(
	rows: readonly CalendarChangeRow[],
	headSeq: number,
	limit = CALENDAR_CHANGES_PAGE,
): { eventIds: string[]; seq: number; hasMore: boolean } {
	const hasMore = rows.length > limit;
	const page = rows.slice(0, limit);
	const eventIds = [...new Set(page.map((row) => row.eventId))];
	return { eventIds, seq: hasMore ? page.at(-1)!.seq : headSeq, hasMore };
}
