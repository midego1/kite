"use client";

import { Archive, Mail, MailOpen, Reply, ReplyAll, ShieldAlert, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { useT } from "@/lib/i18n/use-t";
import { MoveToolbarMenu, SnoozeToolbarButton } from "./message-toolbar-menus";
import type { ReaderToolsProps } from "./reader-tools-types";

const ICON = 16;

/** A tool with its word beside the icon; a narrow reader keeps the word for assistive technology (`glass-reader.css`). */
function Label({ children }: { children: string }) {
	return <span className="glass-tool-label">{children}</span>;
}

/** The actions a phone's bottom bar leaves to "More actions". */
function WideTools(props: ReaderToolsProps) {
	const t = useT();
	const { slot, manageDisabled } = props;
	const spamLabel = props.shortcutsEnabled ? t("Report spam (!)") : t("Report spam");
	return (
		<>
			{props.canReplyAll &&
				slot(
					"replyAll",
					<Tooltip label={t("Reply all")}>
						<Button
							type="button"
							variant="ghost"
							size="roundedSM"
							aria-label={t("Reply all")}
							disabled={props.answerDisabled}
							onClick={() => props.onReply("replyAll")}
						>
							<ReplyAll size={ICON} className="rtl:-scale-x-100" />
						</Button>
					</Tooltip>,
				)}
			{slot(
				"move",
				<MoveToolbarMenu
					actions={props.moveActions}
					mailboxId={props.mailboxId}
					disabled={manageDisabled}
					iconSize={ICON}
					onAction={props.onAction}
				/>,
			)}
			{slot(
				"spam",
				<Tooltip label={spamLabel}>
					<Button
						type="button"
						variant="ghost"
						size="roundedSM"
						aria-label={spamLabel}
						disabled={manageDisabled || props.status === "spam" || props.direction !== "inbound"}
						onClick={() => props.onAction("spam")}
					>
						<ShieldAlert size={ICON} />
					</Button>
				</Tooltip>,
			)}
		</>
	);
}

/**
 * The glass reader's toolbar actions: Reply, Archive, Snooze and Trash with their words, then the quieter icons. The
 * same row is the phone's bottom bar.
 */
export function GlassReaderTools(props: ReaderToolsProps) {
	const t = useT();
	const { slot, fixedSlot, shortcutsEnabled, isMobile, manageDisabled, trash } = props;
	const replyLabel = shortcutsEnabled ? t("Reply (r)") : t("Reply");
	const archiveLabel = shortcutsEnabled ? t("Archive (e)") : t("Archive");
	const trashName = trash.forever ? trash.label : shortcutsEnabled ? t("Move to trash (#)") : t("Move to trash");
	const markLabel = props.read ? t("Mark as unread") : t("Mark as read");
	return (
		<>
			{!props.draft &&
				slot(
					"reply",
					<Tooltip label={replyLabel}>
						<Button
							type="button"
							variant="ghost"
							size="roundedSM"
							data-labelled
							aria-label={replyLabel}
							disabled={props.answerDisabled}
							onClick={() => props.onReply("reply")}
						>
							<Reply size={ICON} className="rtl:-scale-x-100" />
							<Label>{t("Reply")}</Label>
						</Button>
					</Tooltip>,
				)}
			{slot(
				"archive",
				<Tooltip label={archiveLabel}>
					<Button
						type="button"
						variant="ghost"
						size="roundedSM"
						data-labelled
						aria-label={archiveLabel}
						disabled={manageDisabled || props.status === "archived"}
						onClick={() => props.onAction("archive")}
					>
						<Archive size={ICON} />
						<Label>{t("Archive")}</Label>
					</Button>
				</Tooltip>,
			)}
			{props.snoozable &&
				slot(
					"snooze",
					<SnoozeToolbarButton
						messageId={props.messageId}
						snoozable
						labelled
						disabled={manageDisabled}
						iconSize={ICON}
					/>,
				)}
			{fixedSlot(
				<Tooltip label={trash.forever ? trash.label : shortcutsEnabled ? t("Delete (#)") : t("Delete")}>
					<Button
						type="button"
						variant="ghost"
						size="roundedSM"
						data-labelled
						data-tone={trash.forever ? "danger" : undefined}
						aria-label={trashName}
						disabled={manageDisabled}
						onClick={trash.run}
					>
						<Trash2 size={ICON} />
						<Label>{trash.forever ? t("Delete forever") : t("Trash")}</Label>
					</Button>
				</Tooltip>,
			)}
			{!isMobile && <WideTools {...props} />}
			{slot(
				"mark",
				<Tooltip label={markLabel}>
					<Button
						type="button"
						variant="ghost"
						size="roundedSM"
						aria-label={markLabel}
						disabled={props.disabled}
						onClick={() => props.onAction(props.read ? "unread" : "read")}
					>
						{props.read ? <Mail size={ICON} /> : <MailOpen size={ICON} />}
					</Button>
				</Tooltip>,
			)}
			{props.notes}
		</>
	);
}
