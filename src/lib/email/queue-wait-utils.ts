const HOUR_MS = 60 * 60_000;

/**
 * How long a message that could not go out (or an assistant request that could not be read) waits for whatever is in
 * the way, usually the file storage. An outage of a night heals by itself, and nothing goes out more than a day late:
 * its author learns that it failed and decides.
 */
export const SEND_WAIT_LIMIT_MS = 24 * HOUR_MS;

/**
 * How long received mail is tried again. A day less than the week the raw message is kept (`RAW_SWEEP_MIN_AGE_MS`), so
 * it is still there on the last try and an administrator can still act on the alert.
 */
export const RECEIVE_WAIT_LIMIT_MS = 6 * 24 * HOUR_MS;

/** Between the queue's own quick tries (seconds apart) and the next round. */
const SHORTEST_WAIT_SECONDS = 5 * 60;
const LONGEST_WAIT_SECONDS = 60 * 60;

/**
 * Seconds until the next round for work that has waited `waitedMs`: a quarter of that, between five minutes and an
 * hour. A short outage is noticed soon after it ends, and a long one costs one try an hour.
 */
export function nextRoundDelaySeconds(waitedMs: number): number {
	return Math.min(LONGEST_WAIT_SECONDS, Math.max(SHORTEST_WAIT_SECONDS, Math.ceil(waitedMs / 4000)));
}

/** The longest a queue holds a message; a later send is queued again when it comes. */
export const MAX_QUEUE_DELAY_SECONDS = 24 * 60 * 60;
