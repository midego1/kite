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
/** While an Undo is offered, a switch of account in another tab does not reload this one. */
let endWork: (() => void) | null = null;
/** One Undo request per message at a time, so a double click cannot ask twice. */
const undoing = new Set<string>();
/** What a bar said whose time ran out while its Undo was under way: the answer to that Undo decides instead. */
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
	if (next.length > 0) endWork ??= beginUnfinishedWork(true);
	else {
		endWork?.();
		endWork = null;
	}
	for (const listener of listeners) listener();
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
	setHeld(held.map((item) => (item.messageId === messageId ? { ...item, failed: error } : item)));
}

function say(message: ComposeToastState) {
	if (message) (message.type === "error" ? toast.error : toast.success)(message.message);
}

function finish(messageId: string, message: ComposeToastState) {
	const item = held.find((candidate) => candidate.messageId === messageId);
	if (!item) return;
	setHeld(held.filter((candidate) => candidate !== item));
	if (item.docked?.mounted) item.docked.over(message);
	else say(message);
}

/** The message went out, is gone or was dismissed: its bar leaves for good, and `message` is said once. */
export function endHeldSend(messageId: string, message: ComposeToastState) {
	if (undoing.has(messageId)) overdue.set(messageId, message);
	else finish(messageId, message);
}

/**
 * Takes a held message back as a draft: in the composer still docked for it, else in a new one. The bar stays up while
 * the request runs, so a failure that leaves the message held keeps its Undo and Send now; only an answer that says the
 * message is a draft again, gone or already out removes it.
 */
export async function undoHeldSend(messageId: string) {
	const item = held.find((candidate) => candidate.messageId === messageId);
	if (!item || undoing.has(messageId)) return;
	undoing.add(messageId);
	const user = tabAccount();
	const outcome = await requestUndoSend(item);
	undoing.delete(messageId);
	const late = overdue.get(messageId);
	overdue.delete(messageId);
	// The tab itself took another account meanwhile, which cannot open this draft.
	if (tabAccount() !== user) return;
	if (!("draftId" in outcome)) {
		const problem = outcome.error ? { type: "error" as const, message: outcome.error } : null;
		if (outcome.gone) return finish(messageId, problem ?? late ?? null);
		say(problem);
		if (late !== undefined) finish(messageId, late);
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
