/** How long a page's own data (mailboxes, a list, the counts) waits before it is asked for again after a failure. */
const LOAD_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000, 8_000];

/** Whether an answer with this status may well be another one a moment later: the server's trouble, not a refusal. */
export function isPassingFailure(status: number): boolean {
	return status === 408 || status === 429 || status >= 500;
}

/** Answers that stand for a passing failure; whoever loads one asks again (`loadWithRetries`). */
const passingFailures = new WeakSet<object>();

export function markPassingFailure<T extends object>(answer: T): T {
	passingFailures.add(answer);
	return answer;
}

/** @public Exercised by the unit tests. */
export function isMarkedFailure(answer: unknown): boolean {
	return typeof answer === "object" && answer !== null && passingFailures.has(answer);
}

/**
 * Loads what a page cannot do without: an attempt that throws, or answers with a passing failure, is made again after
 * a while, so one lost request never leaves an empty page behind that only a reload fills. The last attempt's outcome
 * is the caller's. `wanted` is asked before each new attempt; once it says no, the outcome so far is given.
 */
export async function loadWithRetries<T>(
	attempt: () => Promise<T>,
	wanted: () => boolean,
	delays: readonly number[] = LOAD_RETRY_DELAYS_MS,
): Promise<T> {
	for (const delay of delays) {
		let failure: { error: unknown } | null = null;
		let answer: T | undefined;
		try {
			answer = await attempt();
			if (!isMarkedFailure(answer)) return answer;
		} catch (error) {
			failure = { error };
		}
		if (wanted()) await new Promise((resolve) => setTimeout(resolve, delay));
		if (wanted()) continue;
		if (failure) throw failure.error;
		return answer as T;
	}
	return attempt();
}
