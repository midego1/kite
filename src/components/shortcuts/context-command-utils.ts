import { msg } from "@/lib/i18n/translator";
import type {
	ContextCommandSpec,
	MessagePaletteState,
	SelectionPaletteSource,
	SummaryPaletteSource,
} from "./palette-context-types";

/** What other parts of the reader add to the open message: its star, its summary and its notes. */
export type MessageExtras = {
	starred: boolean | null;
	summary: { scope: SummaryPaletteSource["scope"]; available: boolean } | null;
	notes: { count: number } | null;
	/** Ctrl+P, or ⌘P on a Mac. */
	printShortcut: string;
};

type Spec = ContextCommandSpec | false;

const listed = (specs: Spec[]): ContextCommandSpec[] => specs.filter((spec): spec is ContextCommandSpec => !!spec);

function answerCommands(state: MessagePaletteState): Spec[] {
	if (state.status === "draft")
		return [{ id: "edit-draft", title: msg("Edit draft"), shortcut: state.glass ? "r" : undefined }];
	// Off while an action runs, as the toolbar's own buttons are.
	if (state.cannotAnswer || state.busy) return [];
	return [
		{ id: "reply", title: msg("Reply"), shortcut: "r" },
		state.canReplyAll && { id: "reply-all", title: msg("Reply all"), shortcut: "a" },
		state.canForward && { id: "forward", title: msg("Forward"), shortcut: "f" },
	];
}

/** Filing the message: what read-only access, a running action and a draft take away. */
function fileCommands(state: MessagePaletteState, listKeys: boolean): Spec[] {
	const movable = !state.readOnly && !state.busy && state.status !== "draft";
	return [
		movable &&
			state.status !== "archived" && {
				id: "archive",
				title: msg("Archive"),
				shortcut: listKeys ? undefined : "e",
			},
		movable && state.snoozable && { id: "snooze", title: msg("Snooze") },
		movable && { id: "move", title: msg("Move to") },
	];
}

function aiCommands(state: MessagePaletteState, extras: MessageExtras): Spec[] {
	const summary = extras.summary?.available ? extras.summary : null;
	return [
		!!summary && {
			id: "summarize",
			title: summary.scope === "thread" ? msg("Summarize conversation") : msg("Summarize message"),
		},
		// In a one-message conversation "Summarize message" above is already this command.
		state.canSummarizeMessage &&
			extras.summary?.scope !== "message" && { id: "summarize-message", title: msg("Summarize this message") },
		// The words are the reader's, already translated; the English one stays searchable.
		!!state.translateLabel && { id: "translate", text: state.translateLabel, keywords: ["Translate"] },
	];
}

function documentCommands(state: MessagePaletteState, extras: MessageExtras): Spec[] {
	const conversation = state.printConversation;
	return [
		state.canPrint && {
			id: "print",
			title: conversation ? msg("Print conversation") : msg("Print"),
			shortcut: extras.printShortcut,
		},
		state.canPrint && {
			id: "pdf",
			title: conversation ? msg("Download conversation as PDF") : msg("Download PDF"),
		},
		{ id: "original", title: msg("Show original") },
	];
}

/** What acts on the sender, and what gets rid of the message, last so Enter never lands on it by accident. */
function senderCommands(state: MessagePaletteState, listKeys: boolean): Spec[] {
	const manage = !state.readOnly && !state.busy;
	const inbound = manage && state.direction === "inbound";
	return [
		inbound && state.hasUnsubscribeUrl && { id: "unsubscribe", title: msg("Unsubscribe") },
		inbound && { id: "block", title: msg("Block contact") },
		inbound &&
			state.status !== "spam" && {
				id: "spam",
				title: msg("Report spam"),
				shortcut: "!",
			},
		inbound && { id: "phishing", title: msg("Report phishing") },
		manage && {
			id: "trash",
			title: state.deleteForever ? msg("Delete forever") : msg("Move to trash"),
			// In Trash and Spam the key moves instead of deleting for good.
			shortcut: state.deleteForever || listKeys ? undefined : "#",
		},
	];
}

/**
 * The commands of the open message, under the same conditions as the reader's toolbar and menus. What does not
 * apply is left out rather than greyed.
 */
export function listMessageCommands(state: MessagePaletteState, extras: MessageExtras): ContextCommandSpec[] {
	const listKeys = state.listSelectionCount > 0;
	const draft = state.status === "draft";
	return listed([
		...answerCommands(state),
		...fileCommands(state, listKeys),
		!draft && !state.busy && { id: "mark", title: state.read ? msg("Mark as unread") : msg("Mark as read") },
		extras.starred !== null && { id: "star", title: extras.starred ? msg("Remove star") : msg("Star") },
		...aiCommands(state, extras),
		!!extras.notes && { id: "notes", title: extras.notes.count > 0 ? msg("Notes") : msg("Add a note") },
		...state.moduleSlots.map((slot) => ({ id: `slot:${slot.id}`, title: slot.label })),
		...documentCommands(state, extras),
		...senderCommands(state, listKeys),
	]);
}

/** The key the list binds to a bulk action; none for one it has no key for. */
function selectionShortcut(action: string, glass: boolean): string | undefined {
	if (action === "archive") return "e";
	if (action === "trash") return "#";
	if (glass && action === "read") return "Shift I";
	if (glass && action === "unread") return "Shift U";
	return undefined;
}

/** Marking first, so that Enter on an untouched palette never moves or deletes the selection. */
const SELECTION_ORDER = ["markRead", "archive", "move", "spam", "phishing", "trash", "deleteForever"];

/** The commands of the checked rows: the selection toolbar's buttons, its Move to menu and Clear selection. */
export function listSelectionCommands(selection: SelectionPaletteSource): ContextCommandSpec[] {
	const specs: ContextCommandSpec[] = selection.actions
		.filter((item) => !item.disabled)
		.map((item) => ({
			id: item.id,
			text: item.label,
			shortcut: selectionShortcut(item.action, selection.glass),
		}));
	if (selection.moveTargets.length > 0 || selection.folders.length > 0)
		specs.push({ id: "move", title: msg("Move to") });
	if (selection.phishing) specs.push({ id: "phishing", title: msg("Report phishing") });
	const rank = (id: string) => {
		const index = SELECTION_ORDER.indexOf(id);
		return index < 0 ? SELECTION_ORDER.length : index;
	};
	specs.sort((a, b) => rank(a.id) - rank(b.id));
	specs.push({ id: "clear", title: msg("Clear selection") });
	return specs;
}
