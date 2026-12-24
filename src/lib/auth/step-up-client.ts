import type { StepUpChallenge } from "./step-up-utils";

/**
 * The browser side of step-up proof: `authFetch` calls `requestStepUp` when a route answers `STEP_UP_REQUIRED`, the
 * one `StepUpDialogHost` (mounted in `providers.tsx`) asks the person to confirm it is them, and the request is sent
 * again. Requests that need a proof while the dialog is open wait for the same answer instead of opening it twice.
 */

export type PendingStepUp = { id: number; challenge: StepUpChallenge };
type Listener = (pending: PendingStepUp | null) => void;

let nextId = 1;
let open: (PendingStepUp & { waiting: ((proved: boolean) => void)[] }) | null = null;
const listeners = new Set<Listener>();

function publish() {
	const pending = open ? { id: open.id, challenge: open.challenge } : null;
	for (const listener of listeners) listener(pending);
}

/** Resolves true once the person confirmed it is them, false when they cancelled (or nothing can ask them). */
export function requestStepUp(challenge: StepUpChallenge): Promise<boolean> {
	if (!listeners.size || !challenge.methods.length) return Promise.resolve(false);
	return new Promise((resolve) => {
		if (open) {
			open.waiting.push(resolve);
			// A route that needs a second factor narrows a dialog that offered the password too.
			if (challenge.secondFactor && !open.challenge.secondFactor) {
				open.challenge = challenge;
				publish();
			}
			return;
		}
		open = { id: nextId++, challenge, waiting: [resolve] };
		publish();
	});
}

export function settleStepUp(id: number, proved: boolean) {
	if (!open || open.id !== id) return;
	const { waiting } = open;
	open = null;
	for (const resolve of waiting) resolve(proved);
	publish();
}

/** Closes the question: it was asked for an account this tab no longer shows. */
export function cancelStepUp() {
	if (open) settleStepUp(open.id, false);
}

export function subscribeToStepUp(listener: Listener): () => void {
	listeners.add(listener);
	listener(open ? { id: open.id, challenge: open.challenge } : null);
	return () => {
		listeners.delete(listener);
	};
}

/** Whether a request body can be sent a second time unchanged (a stream cannot). */
export function canResend(body: BodyInit | null | undefined): boolean {
	if (body === undefined || body === null) return true;
	return (
		typeof body === "string" ||
		body instanceof URLSearchParams ||
		body instanceof Blob ||
		body instanceof ArrayBuffer ||
		ArrayBuffer.isView(body) ||
		(typeof FormData !== "undefined" && body instanceof FormData)
	);
}
