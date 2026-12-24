import toast from "react-hot-toast";
import { AUTH_SESSION_CHANGED_EVENT } from "@/lib/auth/client";
import { beginUnfinishedWork, tabAccount } from "@/lib/auth/tab-account";
import { t } from "@/lib/i18n/translator";
import type { ComposeToastState } from "./compose-toast";
import { requestUndoSend } from "./undo-send-client";
import type { DockedSend, HeldSend, PendingUndoSend } from "./undo-send-types";

/*
 * The messages in their undo window. This is the only place that knows them: UndoSendHost draws one bar for each, and
 * a composer that stays on screen behind its own bar (a docked reply) is only told how it ended. So a message that was
 * undone, sent or is gone leaves once, and no composer that mounts or unmounts later has a copy to put back.
 */
const NONE: HeldSend[] = [];
let held = NONE;
const listeners = new Set<() => void>();
/** While something here can still change, a switch of account in another tab does not reload this one. */
let work: { goesOut: boolean; end: () => void } | null = null;
/** What a bar said (Send now) while its Undo was under way: the answer to that Undo decides instead. */
const overdue = new Map<string, ComposeToastState>();
/** Opens a draft as the page is when it is called: never the opener of a page or composer that is gone by then. */
let openDraft: ((draftId: string) => void) | null = null;

/** Names how the page opens a draft now (UndoSendHost); the result takes that back. */
export function openUndoneWith(open: (draftId: string) => void) {
	openDraft = open;
	return () => {
		if (openDraft === open) openDraft = null;
	};
}

function setHeld(next: HeldSend[]) {
	held = next;
	// Only a message that still counts down goes out by itself. After that its Undo or its failure is unfinished, and
	// a message whose outcome is merely awaited is not.
	const goesOut = next.some((item) => !item.ended && item.failed === undefined);
	const unfinished = goesOut || next.some((item) => item.undoing || item.failed !== undefined);
	if (work?.goesOut !== (unfinished ? goesOut : undefined)) {
		const before = work;
		work = unfinished ? { goesOut, end: beginUnfinishedWork(goesOut) } : null;
		before?.end();
	}
	for (const listener of listeners) listener();
}

const find = (messageId: string) => held.find((item) => item.messageId === messageId);

function change(messageId: string, changes: Partial<HeldSend>) {
	setHeld(held.map((item) => (item.messageId === messageId ? { ...item, ...changes } : item)));
}

export function subscribeToHeldSends(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export const heldSends = () => held;
export const noHeldSends = () => NONE;

/**
 * Offers Undo for a message that `sender` just sent. `docked` is the composer that takes it back itself while it is
 * mounted. When the tab took another account before the server answered, that account is offered and told nothing.
 */
export function offerUndoSend(message: PendingUndoSend, sender: string | null, docked?: DockedSend) {
	if (sender !== null && tabAccount() !== sender) {
		if (docked?.mounted) docked.over(null);
		return;
	}
	setHeld([...held.filter((item) => item.messageId !== message.messageId), { ...message, docked }]);
}

/** The provider refused the message (Send now): its bar says so until it is edited or dismissed. */
export function failHeldSend(messageId: string, error: string) {
	change(messageId, { failed: error });
}

/**
 * The countdown is over. A docked reply is done then: what became of its message is found out without it, unless an
 * Undo is still on its way, which would bring the reply back.
 */
export function endUndoWindow(messageId: string) {
	if (!find(messageId)?.ended) change(messageId, { ended: true });
	release(messageId);
}

function release(messageId: string) {
	const item = find(messageId);
	if (!item?.ended || item.undoing || !item.docked) return;
	const { docked } = item;
	change(messageId, { docked: undefined, inline: docked.mounted && docked.inline });
	if (docked.mounted) docked.over(null);
}

function say(message: ComposeToastState) {
	if (message) (message.type === "error" ? toast.error : toast.success)(message.message);
}

function finish(messageId: string, message: ComposeToastState) {
	const item = find(messageId);
	if (!item) return;
	setHeld(held.filter((candidate) => candidate !== item));
	if (item.docked?.mounted) item.docked.over(message);
	else say(message);
}

/** The message went out, is gone or was dismissed: its bar leaves for good, and `message` is said once. */
export function endHeldSend(messageId: string, message: ComposeToastState) {
	if (find(messageId)?.undoing) overdue.set(messageId, message);
	else finish(messageId, message);
}

/**
 * Takes a held message back as a draft: in the composer still docked for it, else in a new one. The bar stays up while
 * the request runs, so a failure that leaves the message held keeps its Undo and Send now; only an answer that says the
 * message is a draft again, gone or already out removes it.
 */
export async function undoHeldSend(messageId: string) {
	const item = find(messageId);
	// One request at a time, so a double click cannot ask twice.
	if (!item || item.undoing) return;
	change(messageId, { undoing: true });
	const outcome = await requestUndoSend(item);
	const late = overdue.get(messageId);
	overdue.delete(messageId);
	// The tab itself took another account meanwhile, which cannot open this draft; back in the first one the page has
	// started over, and the draft is in Drafts.
	if (!find(messageId)) return;
	if ("sent" in outcome) {
		finish(messageId, { type: "success", message: t("Message sent") });
		window.dispatchEvent(new CustomEvent("kite:messages-changed", { detail: { changedIds: [] } }));
		return;
	}
	if (!("draftId" in outcome)) {
		const problem = outcome.error ? { type: "error" as const, message: outcome.error } : null;
		if (outcome.gone) return finish(messageId, problem ?? late ?? null);
		say(problem);
		change(messageId, { undoing: false });
		if (late !== undefined) finish(messageId, late);
		else release(messageId);
		return;
	}
	setHeld(held.filter((candidate) => candidate.messageId !== messageId));
	if (item.docked?.mounted) return item.docked.undone(outcome.draftId, item.snapshot);
	openDraft?.(outcome.draftId);
	toast.success(t("Sending undone"));
	window.dispatchEvent(new CustomEvent("kite:messages-changed", { detail: { changedIds: [] } }));
}

// Another account in this tab can neither undo nor hurry these messages, and must not read their subjects.
if (typeof window !== "undefined") {
	window.addEventListener?.(AUTH_SESSION_CHANGED_EVENT, () => {
		for (const item of held) finish(item.messageId, null);
	});
}
