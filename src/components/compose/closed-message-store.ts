import { AUTH_SESSION_CHANGED_EVENT } from "@/lib/auth/client";
import { beginUnfinishedWork, saveBeforeSwitch, tabAccount } from "@/lib/auth/tab-account";
import type { ClosedMessage } from "./closed-message-types";

/*
 * The messages whose composer closed and whose last save then failed. Their words are nowhere but here, so they are kept
 * while the page lives: ClosedMessageHost says so, and a composer opened for one takes it in place of the stored draft.
 */
const NONE: ClosedMessage[] = [];
let closed = NONE;
const listeners = new Set<() => void>();
/** Set while something is kept: leaving the page asks first, and the account is not switched from under it. */
let release: (() => void) | null = null;

/** For `beforeunload`: the browser asks before the page goes. */
export function askBeforeLeaving(event: Event) {
	event.preventDefault();
}

function hold() {
	const endWork = beginUnfinishedWork();
	const forgetSave = saveBeforeSwitch(() => Promise.resolve(false));
	window.addEventListener("beforeunload", askBeforeLeaving);
	return () => {
		endWork();
		forgetSave();
		window.removeEventListener("beforeunload", askBeforeLeaving);
	};
}

function set(next: ClosedMessage[]) {
	closed = next;
	if (next.length && !release) release = hold();
	if (!next.length) {
		release?.();
		release = null;
	}
	for (const listener of listeners) listener();
}

/** Keeps `message`, in place of what was kept of the same draft before. */
export function keepClosedMessage(message: ClosedMessage) {
	if (message.account !== tabAccount()) return;
	const sameDraft = (item: ClosedMessage) => !!message.draftId && item.draftId === message.draftId;
	// The composer that closed last has the newest words, whichever save failed last.
	if (closed.some((item) => sameDraft(item) && item.closedAt > message.closedAt)) return;
	set([...closed.filter((item) => !sameDraft(item)), message]);
}

/** What is kept of `draftId`, which a composer opened for that draft shows. */
export function closedMessageFor(draftId: string | null | undefined): ClosedMessage | null {
	return (draftId && closed.find((item) => item.draftId === draftId && item.account === tabAccount())) || null;
}

export function dropClosedMessage(key: string) {
	if (closed.some((item) => item.key === key)) set(closed.filter((item) => item.key !== key));
}

export function subscribeToClosedMessages(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export const closedMessages = () => closed;
export const noClosedMessages = () => NONE;

// Another account in this tab: nothing of the one before is shown to it.
if (typeof window !== "undefined") window.addEventListener(AUTH_SESSION_CHANGED_EVENT, () => set(NONE));
