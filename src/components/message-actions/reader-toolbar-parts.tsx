"use client";

import clsx from "clsx";
import { Archive, Ban, BellOff, Forward, Mail, MailOpen, Reply, ReplyAll, ShieldAlert, StickyNote } from "lucide-react";
import type { ReactNode } from "react";
import type { BulkMessageAction } from "@/app/api/messages/bulk/types";
import { OVERFLOW_FIXED_ATTR, OVERFLOW_ID_ATTR } from "./use-reader-toolbar-overflow";
import { ReportPhishingItem } from "./report-phishing-item";
import type { ReaderToolbarNotes, ReplyMode } from "./types";
import { useT } from "@/lib/i18n/use-t";

export const MORE_ITEM_CLASS =
	"flex w-full items-center gap-2 rounded-lg px-3 py-2 text-start text-sm text-neutral-700 hover:bg-neutral-100 pointer-coarse:py-3 disabled:cursor-not-allowed disabled:text-neutral-400";

/**
 * One action of the reader toolbar's row. An action that has overflowed stays rendered, but invisible and out of
 * flow, so its natural width can still be measured; `fixed` marks what never moves (More actions, Delete).
 */
export function ToolbarSlot({
	id,
	visible = true,
	fixed,
	children,
}: {
	id?: string;
	visible?: boolean;
	fixed?: boolean;
	children: ReactNode;
}) {
	const marker = fixed ? { [OVERFLOW_FIXED_ATTR]: "" } : { [OVERFLOW_ID_ATTR]: id };
	return (
		<span {...marker} className={clsx("inline-flex shrink-0", !visible && "pointer-events-none invisible absolute")}>
			{children}
		</span>
	);
}

/** The conversation's Notes button as an overflowable action; nothing where the conversation offers no notes. */
export function NotesToolbarSlot({ notes, visible }: { notes?: ReaderToolbarNotes; visible: boolean }) {
	if (!notes) return null;
	return (
		<ToolbarSlot id="notes" visible={visible}>
			{notes.button}
		</ToolbarSlot>
	);
}

/** Notes in "More actions", once the button has moved there; `onSelect` closes the menu first. */
export function NotesMoreItem({
	notes,
	overflowed,
	onSelect,
}: {
	notes?: ReaderToolbarNotes;
	overflowed: boolean;
	onSelect: () => void;
}) {
	if (!notes || !overflowed) return null;
	return (
		<button
			type="button"
			className={MORE_ITEM_CLASS}
			onClick={() => {
				onSelect();
				notes.onOpen();
			}}
		>
			<StickyNote className="h-4 w-4" />
			{notes.label}
		</button>
	);
}

type LeadItemsProps = {
	isMobile: boolean;
	/** The glass reader's phone bar keeps Archive and Mark itself, and leaves Report spam to this menu. */
	glass?: boolean;
	/** Whether a toolbar action moved into the menu because the row had no room for it. */
	overflowed: (id: string) => boolean;
	canReplyAll: boolean;
	canForward: boolean;
	read: boolean;
	disabled: boolean;
	/** Reply, reply all and forward: off while busy and for mail the user may only read. */
	answerDisabled: boolean;
	archiveDisabled: boolean;
	spamDisabled: boolean;
	onReply: (mode: ReplyMode) => void;
	onForward: () => void;
	onAction: (action: BulkMessageAction) => void;
};

/** Which of Archive, Reply all, Mark and Report spam the menu holds for the row. */
function leadItemFlags({ isMobile, glass, overflowed, canReplyAll }: LeadItemsProps) {
	const classicMobile = isMobile && !glass;
	return {
		showArchive: classicMobile || overflowed("archive"),
		showReplyAll: canReplyAll && (isMobile || overflowed("replyAll")),
		showMark: classicMobile || overflowed("mark"),
		showSpam: overflowed("spam") || (isMobile && !!glass),
	};
}

/** The first entries of "More actions": on a phone the ones the row never holds, and on any width whichever of the
 * row's actions did not fit. */
export function ReaderMoreLeadItems(props: LeadItemsProps) {
	const t = useT();
	const { overflowed, read } = props;
	const { showArchive, showReplyAll, showMark, showSpam } = leadItemFlags(props);
	const any = showArchive || showReplyAll || showMark || showSpam || overflowed("reply");
	return (
		<>
			{overflowed("reply") && (
				<button
					type="button"
					className={MORE_ITEM_CLASS}
					disabled={props.answerDisabled}
					onClick={() => props.onReply("reply")}
				>
					<Reply className="h-4 w-4 rtl:-scale-x-100" />
					{t("Reply")}
				</button>
			)}
			{showArchive && (
				<button
					type="button"
					className={MORE_ITEM_CLASS}
					disabled={props.archiveDisabled}
					onClick={() => props.onAction("archive")}
				>
					<Archive className="h-4 w-4" />
					{t("Archive")}
				</button>
			)}
			{showReplyAll && (
				<button
					type="button"
					className={MORE_ITEM_CLASS}
					disabled={props.answerDisabled}
					onClick={() => props.onReply("replyAll")}
				>
					<ReplyAll className="h-4 w-4 rtl:-scale-x-100" />
					{t("Reply all")}
				</button>
			)}
			{props.isMobile && props.canForward && (
				<button type="button" className={MORE_ITEM_CLASS} disabled={props.answerDisabled} onClick={props.onForward}>
					<Forward className="h-4 w-4 rtl:-scale-x-100" />
					{t("Forward")}
				</button>
			)}
			{showMark && (
				<button
					type="button"
					className={MORE_ITEM_CLASS}
					disabled={props.disabled}
					onClick={() => props.onAction(read ? "unread" : "read")}
				>
					{read ? <Mail className="h-4 w-4" /> : <MailOpen className="h-4 w-4" />}
					{read ? t("Mark as unread") : t("Mark as read")}
				</button>
			)}
			{showSpam && (
				<button
					type="button"
					className={MORE_ITEM_CLASS}
					disabled={props.spamDisabled}
					onClick={() => props.onAction("spam")}
				>
					<ShieldAlert className="h-4 w-4" />
					{t("Report spam")}
				</button>
			)}
			{any && <hr className="my-1 border-neutral-100" />}
		</>
	);
}

/**
 * Unsubscribe, Block contact and Report phishing in "More actions" for received mail. Each acts for the whole
 * mailbox, so mail the user may only read (`manageDisabled`) offers none of them; Unsubscribe without a link
 * trashes the sender's mail, which is already done in Trash.
 */
export function ReaderSenderItems(props: {
	manageDisabled: boolean;
	hasUnsubscribeUrl: boolean;
	trashed: boolean;
	onUnsubscribe: () => void;
	onBlock: () => void;
	onReportPhishing: () => void;
}) {
	const t = useT();
	return (
		<>
			<button
				type="button"
				className={MORE_ITEM_CLASS}
				disabled={props.manageDisabled || (!props.hasUnsubscribeUrl && props.trashed)}
				onClick={props.onUnsubscribe}
			>
				<BellOff className="h-4 w-4 shrink-0" />
				{t("Unsubscribe")}
			</button>
			<button type="button" className={MORE_ITEM_CLASS} disabled={props.manageDisabled} onClick={props.onBlock}>
				<Ban className="h-4 w-4" />
				{t("Block contact")}
			</button>
			<ReportPhishingItem disabled={props.manageDisabled} onSelect={props.onReportPhishing} />
			<hr className="my-1 border-neutral-100" />
		</>
	);
}
