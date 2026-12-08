import type { BulkMessageAction } from "@/app/api/messages/bulk/types";
import type { ShortcutDefinition } from "@/components/shortcuts/types";
import type { MessageDirection } from "@/hooks/types";
import type { ReplyMode } from "./types";
import { t } from "@/lib/i18n/translator";

type MessageShortcutInput = {
	status: string;
	direction: MessageDirection;
	runAction: (action: BulkMessageAction) => unknown;
	handleReply: (mode: ReplyMode) => unknown;
	/** Does nothing while the message's details needed to quote it are still loading. */
	forward: () => unknown;
	canReplyAll: boolean;
	back: () => void;
	/** Escape, bound by the glass reader only. */
	close?: () => void;
	/** Prints the open message (or its conversation) instead of the app page. */
	print?: () => void;
};

/** The reader's single-key shortcuts for one message. */
export function messageShortcuts({
	status,
	direction,
	runAction,
	handleReply,
	forward,
	canReplyAll,
	back,
	close,
	print,
}: MessageShortcutInput): ShortcutDefinition[] {
	const archive = () => {
		if (status !== "archived") void runAction("archive");
	};
	const shortcuts: ShortcutDefinition[] = [
		{ key: "e", label: t("Archive Message"), category: "Actions", action: archive },
		{ key: "y", label: t("Archive Message"), category: "Actions", action: archive },
		{
			key: "#",
			label: t("Move to Trash"),
			category: "Actions",
			action: () => {
				if (status !== "trash") void runAction("trash");
			},
		},
		{ key: "r", label: t("Reply to Message"), category: "Composing", action: () => void handleReply("reply") },
		{
			key: "a",
			label: t("Reply All"),
			category: "Composing",
			action: () => void handleReply(canReplyAll ? "replyAll" : "reply"),
		},
		{ key: "f", label: t("Forward Message"), category: "Composing", action: () => void forward() },
		{
			key: "!",
			label: t("Report Spam"),
			category: "Actions",
			action: () => {
				if (status !== "spam" && direction === "inbound") void runAction("spam");
			},
		},
		// Shift+U is "mark as unread" in the list beside the reader.
		{ key: "u", unshifted: true, label: t("Back to List"), category: "Navigation", action: back },
	];
	// With rows checked, Escape is the list's: it clears the selection.
	if (close) shortcuts.push({ key: "Escape", label: t("Back to List"), category: "Navigation", action: close });
	// Ctrl+P on Windows and Linux, Cmd+P on a Mac: the reader prints the message, not the app around it.
	if (print)
		shortcuts.push({
			key: "p",
			modifiers: ["meta", "ctrl"],
			label: t("Print Message"),
			category: "Actions",
			action: print,
		});
	return shortcuts;
}

const LIST_SELECTION_SHORTCUT_KEYS = ["e", "y", "#", "Escape"];

/**
 * With rows checked in the list beside it, e/y (archive), # (trash) and Escape belong to that selection (the list's
 * own hotkeys), not to this one open, unchecked message; reply/forward/report spam/print/back stay on.
 */
export function reachableMessageShortcuts(
	shortcuts: ShortcutDefinition[],
	listSelectionCount: number,
): ShortcutDefinition[] {
	if (listSelectionCount === 0) return shortcuts;
	return shortcuts.filter((shortcut) => !LIST_SELECTION_SHORTCUT_KEYS.includes(shortcut.key));
}
