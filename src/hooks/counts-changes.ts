import type { MessageCountsDelta } from "./types";

/**
 * Read marks whose numbers are already on screen while their request is still out. A counts answer from that time may
 * have been counted before or after the mark, and nothing in it says which, so `fetchMessageCounts` waits for these.
 */
const underway = new Set<object>();
let waiting: (() => void)[] = [];
/** Goes up with every change shown ahead of the server, and every one taken back. */
let changes = 0;

/** A mark that never answers (a lost connection) holds the counts up no longer than this. */
const LANDING_LIMIT_MS = 5_000;

function endWait(): void {
	const waiters = waiting;
	waiting = [];
	for (const done of waiters) done();
}

if (typeof window !== "undefined") {
	window.addEventListener?.("kite:message-counts-delta", () => {
		changes += 1;
	});
}

function announce(detail: MessageCountsDelta): void {
	window.dispatchEvent(new CustomEvent<MessageCountsDelta>("kite:message-counts-delta", { detail }));
}

/**
 * Moves the counts at once for a change whose request goes out now. Call what it returns when the request has
 * answered, with what did not go through, if anything, to take that back. A change of an account the tab has left
 * takes nothing back: the counts are another account's by then.
 */
export function startCountsChange(delta: MessageCountsDelta | null): (undo?: MessageCountsDelta | null) => void {
	if (!delta) return () => {};
	const change = {};
	underway.add(change);
	announce(delta);
	return (undo) => {
		if (!underway.delete(change)) return;
		if (undo) announce(undo);
		if (underway.size === 0) endWait();
	};
}

/** Changes seen so far: a counts answer is only exact when this is the same before its request and after. */
export function countsChangeNumber(): number {
	return changes;
}

/** Null when no change is on its way, else a promise that resolves once all have landed or took too long. */
export function countsChangesLanded(): Promise<void> | null {
	if (underway.size === 0) return null;
	return new Promise((resolve) => {
		const limit = setTimeout(resolve, LANDING_LIMIT_MS);
		waiting.push(() => {
			clearTimeout(limit);
			resolve();
		});
	});
}

/** Another account: its counts have nothing to do with what is still on its way. */
export function forgetCountsChanges(): void {
	underway.clear();
	endWait();
}
