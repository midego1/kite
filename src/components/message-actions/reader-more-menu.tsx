"use client";

import clsx from "clsx";
import {
	Archive,
	Ban,
	BellOff,
	ChevronDown,
	Command,
	FolderInput,
	Forward,
	Mail,
	MailOpen,
	Reply,
	ReplyAll,
	ShieldAlert,
	ShieldX,
} from "lucide-react";
import { createElement, useState, type ReactNode } from "react";
import { SnoozeMenuItem } from "@/components/messages/snooze-picker";
import { useT } from "@/lib/i18n/use-t";
import { ToolbarFolderButtons } from "./message-toolbar-menus";
import { MORE_ITEM_CLASS } from "./reader-toolbar-parts";
import type { ReaderMoreMenuProps } from "./reader-tools-types";

type Group = "snooze" | "move" | "report";

/** An entry that opens its choices below itself, which works with a finger as well as a pointer. */
function MenuGroup({
	label,
	icon,
	open,
	onToggle,
	disabled,
	children,
}: {
	label: string;
	icon: ReactNode;
	open: boolean;
	onToggle: () => void;
	disabled?: boolean;
	children: ReactNode;
}) {
	return (
		<div>
			<button type="button" className={MORE_ITEM_CLASS} aria-expanded={open} disabled={disabled} onClick={onToggle}>
				{icon}
				{label}
				<ChevronDown
					aria-hidden="true"
					className={clsx("ms-auto h-4 w-4 shrink-0 text-neutral-400 transition-transform", open && "rotate-180")}
				/>
			</button>
			{open && <div className="mb-1 ms-3 border-s border-neutral-100 ps-1">{children}</div>}
		</div>
	);
}

/** What the toolbar had no room for, first. */
function OverflowedItems(
	props: ReaderMoreMenuProps & { snoozeOpen: boolean; onSnoozeOpenChange: (open: boolean) => void },
) {
	const t = useT();
	const { overflowed } = props;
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
			{overflowed("archive") && (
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
			{overflowed("snooze") && (
				<SnoozeMenuItem
					messageId={props.messageId}
					expanded={props.snoozeOpen}
					onExpandedChange={props.onSnoozeOpenChange}
					onSnoozed={props.onClose}
				/>
			)}
		</>
	);
}

/** Reply all, Forward while the toolbar has no button for it, and the read mark. */
function AnswerItems(props: ReaderMoreMenuProps) {
	const t = useT();
	const { read } = props;
	return (
		<>
			{props.canReplyAll && (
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
			{props.canForward && (
				<button type="button" className={MORE_ITEM_CLASS} disabled={props.answerDisabled} onClick={props.onForward}>
					<Forward className="h-4 w-4 rtl:-scale-x-100" />
					{t("Forward")}
				</button>
			)}
			{/* A draft has no read mark, as in the command palette. */}
			{props.status !== "draft" && (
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
		</>
	);
}

/**
 * Move to: the way back to the Inbox where there is one, and the mailbox's own folders. Archived, Spam and Trash are
 * not repeated here: Archive and Delete are on the toolbar and spam is reported below.
 */
function MoveGroup(props: ReaderMoreMenuProps & { open: boolean; onToggle: () => void }) {
	const t = useT();
	const back = props.moveActions.filter((item) => item.action === "inbox");
	return (
		<MenuGroup
			label={t("Move to")}
			icon={<FolderInput className="h-4 w-4" />}
			open={props.open}
			onToggle={props.onToggle}
			disabled={props.manageDisabled}
		>
			{back.map((item) => (
				<button key={item.action} type="button" className={MORE_ITEM_CLASS} onClick={() => props.onAction(item.action)}>
					{createElement(item.icon, { size: 16 })}
					{item.label}
				</button>
			))}
			<ToolbarFolderButtons
				mailboxId={props.mailboxId}
				onMove={(folderId) => props.onAction("folder", folderId)}
				className={MORE_ITEM_CLASS}
			/>
			{/* Shown only while the group holds nothing else (`only:`). */}
			<p className="hidden px-3 py-2 text-xs text-neutral-500 only:block">{t("No folders yet")}</p>
		</MenuGroup>
	);
}

/**
 * Report spam (with phishing inside), Unsubscribe and Block, for received mail. Each acts for the whole mailbox, so
 * mail the user may only read (`manageDisabled`) offers none of them; Unsubscribe without a link trashes the
 * sender's mail, which is already done in Trash.
 */
function SenderItems(props: ReaderMoreMenuProps & { open: boolean; onToggle: () => void }) {
	const t = useT();
	return (
		<>
			<MenuGroup
				label={t("Report spam")}
				icon={<ShieldAlert className="h-4 w-4" />}
				open={props.open}
				onToggle={props.onToggle}
				disabled={props.manageDisabled}
			>
				<button
					type="button"
					className={MORE_ITEM_CLASS}
					disabled={props.manageDisabled || props.status === "spam"}
					onClick={() => props.onAction("spam")}
				>
					<ShieldAlert className="h-4 w-4" />
					{t("Report as spam")}
				</button>
				<button
					type="button"
					className={clsx(MORE_ITEM_CLASS, "text-red-600 hover:bg-red-50")}
					disabled={props.manageDisabled}
					onClick={props.onReportPhishing}
				>
					<ShieldX className="h-4 w-4 shrink-0" />
					{t("Report phishing")}
				</button>
			</MenuGroup>
			<button
				type="button"
				className={MORE_ITEM_CLASS}
				disabled={props.manageDisabled || (!props.hasUnsubscribeUrl && props.status === "trash")}
				onClick={props.onUnsubscribe}
			>
				<BellOff className="h-4 w-4 shrink-0" />
				{t("Unsubscribe")}
			</button>
			<button type="button" className={MORE_ITEM_CLASS} disabled={props.manageDisabled} onClick={props.onBlock}>
				<Ban className="h-4 w-4" />
				{t("Block contact")}
			</button>
		</>
	);
}

/**
 * The reader's "More actions": Reply all, Forward, Mark unread, Move to, Report spam, Unsubscribe and Block. Mounted
 * only while the menu is open, so its groups start closed each time.
 */
export function ReaderMoreMenu(props: ReaderMoreMenuProps) {
	const [group, setGroup] = useState<Group | null>(null);
	const toggle = (next: Group) => () => setGroup((current) => (current === next ? null : next));
	return (
		<>
			<OverflowedItems
				{...props}
				snoozeOpen={group === "snooze"}
				onSnoozeOpenChange={(open) => setGroup(open ? "snooze" : null)}
			/>
			<AnswerItems {...props} />
			{/* A draft leaves Drafts only by being sent or deleted. */}
			{props.status !== "draft" && <MoveGroup {...props} open={group === "move"} onToggle={toggle("move")} />}
			{props.direction === "inbound" && (
				<SenderItems {...props} open={group === "report"} onToggle={toggle("report")} />
			)}
		</>
	);
}

/**
 * The last row: the command palette, where everything that is not a button or a row here is listed. A phone has no
 * Cmd+K, so this is its way there.
 */
export function AllCommandsItem({ onSelect }: { onSelect: () => void }) {
	const t = useT();
	return (
		<>
			<hr className="my-1 border-neutral-100" />
			<button type="button" className={MORE_ITEM_CLASS} aria-haspopup="dialog" onClick={onSelect}>
				<Command className="h-4 w-4 shrink-0" aria-hidden="true" />
				{t("All commands")}
			</button>
		</>
	);
}
