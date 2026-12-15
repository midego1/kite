"use client";

import { downloadMessagesPdf, printMessages } from "@/components/messages/print/print-actions";
import { usePaletteSource } from "@/components/shortcuts/palette-registry";
import type { MessagePaletteSource } from "@/components/shortcuts/palette-context-types";
import { supportsPermanentDelete } from "@/lib/messages/permanent-delete-utils";
import type { MessageActionsProps } from "./types";

type ReaderHandlers = Pick<
	MessagePaletteSource,
	| "editDraft"
	| "reply"
	| "forward"
	| "run"
	| "trash"
	| "unsubscribe"
	| "block"
	| "reportPhishing"
	| "showOriginal"
	| "openModuleSlot"
	| "moveActions"
>;

type ReaderState = Pick<
	MessagePaletteSource,
	"busy" | "readOnly" | "cannotAnswer" | "canReplyAll" | "canForward" | "glass" | "listSelectionCount" | "moduleSlots"
>;

/** Offers the open message's actions to the command palette: the reader's own handlers, nothing of its own. */
export function useReaderPaletteSource(props: MessageActionsProps, state: ReaderState, handlers: ReaderHandlers) {
	const { messageId, mailboxId, status, direction, read, unsubscribeUrl, print, translate, onSummarizeMessage } = props;
	const source: MessagePaletteSource = {
		...state,
		...handlers,
		messageId,
		mailboxId,
		status,
		direction,
		read,
		snoozable: direction === "inbound" && status === "received",
		deleteForever: supportsPermanentDelete(status),
		hasUnsubscribeUrl: !!unsubscribeUrl,
		canPrint: !!print,
		printConversation: !!print?.conversation,
		print: () => void (print && printMessages(print.getSources())),
		downloadPdf: () => void (print && downloadMessagesPdf(print.getSources())),
		translateLabel: translate && !translate.disabledReason ? translate.label : null,
		translate: () => translate?.onSelect(),
		canSummarizeMessage: !!onSummarizeMessage,
		summarizeMessage: () => onSummarizeMessage?.(),
	};
	// Everything that changes which commands are listed, or their words.
	const signature = [
		...Object.values(source).filter((value) => typeof value !== "function" && typeof value !== "object"),
		...handlers.moveActions.map((item) => item.label),
		...state.moduleSlots.map((slot) => slot.id),
	].join("|");
	usePaletteSource("message", source, signature);
}
