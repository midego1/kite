"use client";

import { Archive, Mail, MailOpen, Reply, ReplyAll, ShieldAlert, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { useT } from "@/lib/i18n/use-t";
import { MoveToolbarMenu, SnoozeToolbarButton } from "./message-toolbar-menus";
import type { ReaderToolsProps } from "./reader-tools-types";

const iconSize = 16;

function PhoneTools({ slot, fixedSlot, trash, ...props }: ReaderToolsProps) {
	const t = useT();
	const { answerDisabled, manageDisabled, status, direction, onReply, onAction } = props;
	return (
		<>
			{slot(
				"reply",
				<Button
					type="button"
					variant="ghost"
					size="roundedSM"
					aria-label={t("Reply")}
					disabled={answerDisabled}
					onClick={() => onReply("reply")}
				>
					<Reply size={iconSize} className="rtl:-scale-x-100" />
				</Button>,
			)}
			{fixedSlot(
				<Button variant="ghost" size="roundedSM" aria-label={trash.label} disabled={manageDisabled} onClick={trash.run}>
					<Trash2 size={iconSize} />
				</Button>,
			)}
			{slot(
				"spam",
				<Button
					variant="ghost"
					size="roundedSM"
					aria-label={t("Report spam")}
					disabled={manageDisabled || status === "spam" || direction !== "inbound"}
					onClick={() => onAction("spam")}
				>
					<ShieldAlert size={iconSize} />
				</Button>,
			)}
		</>
	);
}

function DesktopTools({ slot, ...props }: ReaderToolsProps) {
	const t = useT();
	const { shortcutsEnabled, canReplyAll, answerDisabled, manageDisabled, status, direction, read } = props;
	const { snoozable, messageId, mailboxId, moveActions, disabled, onReply, onAction } = props;
	return (
		<>
			{/* Zero's labelled "Reply all"; Reply and Forward sit under the message itself. */}
			{canReplyAll &&
				slot(
					"replyAll",
					<Button
						type="button"
						variant="ghost"
						size="roundedSM"
						data-labelled
						disabled={answerDisabled}
						onClick={() => onReply("replyAll")}
					>
						<ReplyAll size={iconSize} className="rtl:-scale-x-100" />
						{t("Reply all")}
					</Button>,
				)}
			{slot(
				"archive",
				<Tooltip label={shortcutsEnabled ? t("Archive (e)") : t("Archive")}>
					<Button
						variant="ghost"
						size="roundedSM"
						aria-label={shortcutsEnabled ? t("Archive (e)") : t("Archive")}
						disabled={manageDisabled || status === "archived"}
						onClick={() => onAction("archive")}
					>
						<Archive size={iconSize} />
					</Button>
				</Tooltip>,
			)}
			{snoozable &&
				slot(
					"snooze",
					<SnoozeToolbarButton messageId={messageId} snoozable disabled={manageDisabled} iconSize={iconSize} />,
				)}
			{slot(
				"move",
				<MoveToolbarMenu
					actions={moveActions}
					mailboxId={mailboxId}
					disabled={manageDisabled}
					iconSize={iconSize}
					onAction={onAction}
				/>,
			)}
			{slot(
				"spam",
				<Tooltip label={shortcutsEnabled ? t("Report spam (!)") : t("Report spam")}>
					<Button
						variant="ghost"
						size="roundedSM"
						aria-label={shortcutsEnabled ? t("Report spam (!)") : t("Report spam")}
						disabled={manageDisabled || status === "spam" || direction !== "inbound"}
						onClick={() => onAction("spam")}
					>
						<ShieldAlert size={iconSize} />
					</Button>
				</Tooltip>,
			)}
			{slot(
				"mark",
				<Tooltip label={read ? t("Mark as unread") : t("Mark as read")}>
					<Button
						variant="ghost"
						size="roundedSM"
						aria-label={read ? t("Mark as unread") : t("Mark as read")}
						disabled={disabled}
						onClick={() => onAction(props.read ? "unread" : "read")}
					>
						{read ? <Mail size={iconSize} /> : <MailOpen size={iconSize} />}
					</Button>
				</Tooltip>,
			)}
		</>
	);
}

/** The classic reader's toolbar actions, before "More actions". */
export function ClassicReaderTools(props: ReaderToolsProps) {
	return (
		<>
			{props.notes}
			{props.isMobile ? <PhoneTools {...props} /> : <DesktopTools {...props} />}
		</>
	);
}

/** The classic desktop reader keeps Delete at the end of the row, after "More actions". */
export function ClassicTrashButton({ isMobile, shortcutsEnabled, manageDisabled, trash, fixedSlot }: ReaderToolsProps) {
	const t = useT();
	if (isMobile) return null;
	return fixedSlot(
		<Tooltip label={trash.forever ? t("Delete forever") : shortcutsEnabled ? t("Delete (#)") : t("Delete")}>
			<Button
				variant="ghost"
				size="roundedSM"
				data-tone="danger"
				aria-label={trash.forever ? trash.label : shortcutsEnabled ? t("Move to trash (#)") : t("Move to trash")}
				disabled={manageDisabled}
				onClick={trash.run}
				className={trash.forever ? "text-red-600 hover:text-red-700" : undefined}
			>
				<Trash2 size={iconSize} />
			</Button>
		</Tooltip>,
	);
}
