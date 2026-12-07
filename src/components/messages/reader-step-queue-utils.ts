import type { QueuedSteps, ReaderDirection } from "./message-detail-navigation-types";

/** Presses kept at most while the neighbours they need are unknown, so holding a key down does not run away. */
const MAX_QUEUED_STEPS = 5;

/** The queue while it still belongs to the open message: waiting at it, or on the way from it to the next one. */
export function liveSteps(steps: QueuedSteps | null, messageId: string | null): QueuedSteps | null {
	return steps && messageId && (steps.at === messageId || steps.from === messageId) ? steps : null;
}

/** Once the step's target is open, presses from the message it left no longer join its queue (Back, then j). */
export function arrivedAt(steps: QueuedSteps | null, messageId: string | null): QueuedSteps | null {
	return steps?.from && steps.at === messageId ? { ...steps, from: null } : steps;
}

/** A j or k press, queued behind the earlier ones; each is carried out once the message it starts from knows its neighbours. */
export function queueStep(steps: QueuedSteps | null, messageId: string, direction: ReaderDirection): QueuedSteps {
	const live = liveSteps(steps, messageId);
	if (!live) return { at: messageId, from: null, directions: [direction] };
	if (live.directions.length >= MAX_QUEUED_STEPS) return live;
	return { ...live, directions: [...live.directions, direction] };
}

/** The first step, taken from `at` to `target`: the rest wait at `target`, and none are left past the end of the list. */
export function takeStep(steps: QueuedSteps | null, at: string, target: string | null): QueuedSteps | null {
	if (!steps || steps.at !== at) return steps;
	return target ? { at: target, from: at, directions: steps.directions.slice(1) } : null;
}
