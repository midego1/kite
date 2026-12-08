"use client";

import { FileCode2, Sparkles, StickyNote } from "lucide-react";
import type { ReactNode } from "react";
import { MessageTranslateItem } from "@/components/messages/message-translate-item";
import { PrintMenuItems } from "@/components/messages/print/print-menu-items";
import { SummarizeMenuItem } from "@/components/messages/thread-summary-card";
import { useT } from "@/lib/i18n/use-t";
import { MORE_ITEM_CLASS } from "./reader-toolbar-parts";
import type { MessageActionsProps } from "./types";

type ReaderExtraItemsProps = Pick<
	MessageActionsProps,
	"summary" | "onSummarizeMessage" | "translate" | "notes" | "print"
> & {
	onShowOriginal: () => void;
	/** The message menu entries of enabled modules. */
	moduleItems: ReactNode;
	onClose: () => void;
};

/** Under the message actions in "More actions": reading help, the conversation's notes and the message as a document. */
export function ReaderExtraItems(props: ReaderExtraItemsProps) {
	const t = useT();
	const { summary, onSummarizeMessage, translate, notes, print, onClose } = props;
	return (
		<>
			<hr className="my-1 border-neutral-100" />
			{summary && <SummarizeMenuItem controller={summary} onSelect={onClose} />}
			{onSummarizeMessage && (
				<button
					type="button"
					className={MORE_ITEM_CLASS}
					onClick={() => {
						onClose();
						onSummarizeMessage();
					}}
				>
					<Sparkles className="h-4 w-4" />
					{t("Summarize this message")}
				</button>
			)}
			{translate && <MessageTranslateItem menu={translate} onClose={onClose} />}
			{notes && (
				<button
					type="button"
					className={MORE_ITEM_CLASS}
					onClick={() => {
						onClose();
						notes.onOpen();
					}}
				>
					<StickyNote className="h-4 w-4" />
					{notes.label}
				</button>
			)}
			{props.moduleItems}
			<button
				type="button"
				className={MORE_ITEM_CLASS}
				onClick={() => {
					onClose();
					props.onShowOriginal();
				}}
			>
				<FileCode2 className="h-4 w-4" />
				{t("Show original")}
			</button>
			<PrintMenuItems print={print} onSelect={onClose} />
		</>
	);
}
