import { AUTH_SESSION_CHANGED_EVENT } from "@/lib/auth/client";
import { beginUnfinishedWork, saveBeforeSwitch, tabAccount } from "@/lib/auth/tab-account";
import type { ClosedMessage, ClosingSave } from "./closed-message-types";

/*
 * The messages of closed composers that their drafts do not hold. Each is kept from the moment its composer closes, while
 * the last save is on its way, and goes once that save has worked. After a failed save its words are nowhere but here,
 * so they stay while the page lives and ClosedMessageHost says so. A composer opened for the draft takes them in place
 * of the stored version. One is never put in place of another: a composer that did not take one in keeps its own beside it.
 * A message that is being sent is here too, from Send until the answer (use-sending-message.ts).
 */
const NONE: ClosedMessage[] = [];
let closed = NONE;
const listeners = new Set<() => void>();
/** The closing saves still on their way, by draft: a later composer's saves wait behind them. */
const closingSaves = new Map<string, ClosingSave>();
/** Set while something is kept: leaving the page asks first. */
let release: (() => void) | null = null;
/** Set while a save has failed: the account is not switched from under what is kept. */
let forgetRefusal: (() => void) | null = null;

/** For `beforeunload`: the browser asks before the page goes. */
export function askBeforeLeaving(event: Event) {
	event.preventDefault();
}

function hold() {
	const endWork = beginUnfinishedWork();
	window.addEventListener("beforeunload", askBeforeLeaving);
	return () => {
		endWork();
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
	// While a save is still on its way, the composer that closed has a switch wait for it.
	const failed = next.some((item) => !item.saving);
	if (failed && !forgetRefusal) forgetRefusal = saveBeforeSwitch(() => Promise.resolve(false));
	if (!failed) {
		forgetRefusal?.();
		forgetRefusal = null;
	}
	for (const listener of listeners) listener();
}

export function keepClosedMessage(message: ClosedMessage) {
	if (message.account === tabAccount()) set([...closed, message]);
}

/** Changes what is kept as `key`, if it still is: a composer may have taken it meanwhile. */
export function updateClosedMessage(key: string, patch: Partial<ClosedMessage>) {
	if (closed.some((item) => item.key === key))
		set(closed.map((item) => (item.key === key ? { ...item, ...patch, key } : item)));
}

/** What was kept last of `draftId`, which a composer opened for that draft shows. */
export function closedMessageFor(draftId: string | null | undefined): ClosedMessage | null {
	const isKept = (item: ClosedMessage) => item.draftId === draftId && item.account === tabAccount() && !item.sending;
	return (draftId && closed.findLast(isKept)) || null;
}

export function keptMessage(key: string): ClosedMessage | null {
	return closed.find((item) => item.key === key && item.account === tabAccount()) ?? null;
}

export function dropClosedMessage(key: string) {
	if (closed.some((item) => item.key === key)) set(closed.filter((item) => item.key !== key));
}

export function trackClosingSave(draftId: string, closing: ClosingSave) {
	closingSaves.set(draftId, closing);
	void closing.done.finally(() => {
		if (closingSaves.get(draftId) === closing) closingSaves.delete(draftId);
	});
}

/** The closing save of `draftId` that is still on its way. */
export function closingSaveFor(draftId: string | null | undefined): ClosingSave | null {
	const closing = draftId ? closingSaves.get(draftId) : undefined;
	return closing && closing.account === tabAccount() ? closing : null;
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
if (typeof window !== "undefined")
	window.addEventListener(AUTH_SESSION_CHANGED_EVENT, () => {
		closingSaves.clear();
		set(NONE);
	});
