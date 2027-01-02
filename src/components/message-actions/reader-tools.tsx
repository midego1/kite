"use client";

import { Archive, Forward, Reply, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { useT } from "@/lib/i18n/use-t";
import { SnoozeToolbarButton } from "./message-toolbar-menus";
import type { ReaderToolsProps } from "./reader-tools-types";

const ICON = 16;

/** The glass tools carry their word; without room for it, it stays for assistive technology (`glass-reader.css`). */
function Label({ show, children }: { show: boolean; children: string }) {
	return show ? <span className="glass-tool-label">{children}</span> : null;
}

/** Reply, which the classic row names on a wide screen and the glass row everywhere. */
function ReplyTool(props: ReaderToolsProps) {
	const t = useT();
	const { glass } = props;
	const label = props.shortcutsEnabled ? t("Reply (r)") : t("Reply");
	const named = glass || !props.isMobile;
	return (
		<Tooltip label={label}>
			<Button
				type="button"
				variant="ghost"
				size="roundedSM"
				data-labelled={named || undefined}
				// The one button the glass row outlines, and where the focus returns when a docked reply closes
				// (compose-context.tsx).
				data-main={glass || undefined}
				data-reply-box={glass ? "" : undefined}
				aria-label={label}
				disabled={props.answerDisabled}
				onClick={() => props.onReply("reply")}
			>
				<Reply size={ICON} className="rtl:-scale-x-100" />
				{glass ? <Label show>{t("Reply")}</Label> : named && t("Reply")}
			</Button>
		</Tooltip>
	);
}

/** Forward, on the glass row only; the classic reader has it under the message. */
function ForwardTool({ answerDisabled, canForward, onForward }: ReaderToolsProps) {
	const t = useT();
	return (
		<Tooltip label={t("Forward")}>
			<Button
				type="button"
				variant="ghost"
				size="roundedSM"
				data-labelled
				aria-label={t("Forward")}
				disabled={answerDisabled || !canForward}
				onClick={onForward}
			>
				<Forward size={ICON} className="rtl:-scale-x-100" />
				<Label show>{t("Forward")}</Label>
			</Button>
		</Tooltip>
	);
}

/** Delete: to Trash, or for good from Trash and Spam. */
function DeleteTool({ glass, shortcutsEnabled, manageDisabled, trash }: ReaderToolsProps) {
	const t = useT();
	const name = trash.forever ? trash.label : shortcutsEnabled ? t("Move to trash (#)") : t("Move to trash");
	const tip = trash.forever ? trash.label : shortcutsEnabled ? t("Delete (#)") : t("Delete");
	return (
		<Tooltip label={tip}>
			<Button
				type="button"
				variant="ghost"
				size="roundedSM"
				data-labelled={glass || undefined}
				data-tone={trash.forever || !glass ? "danger" : undefined}
				aria-label={name}
				disabled={manageDisabled}
				onClick={trash.run}
				className={!glass && trash.forever ? "text-red-600 hover:text-red-700" : undefined}
			>
				<Trash2 size={ICON} />
				<Label show={glass}>{trash.forever ? t("Delete forever") : t("Trash")}</Label>
			</Button>
		</Tooltip>
	);
}

/**
 * The reader's toolbar actions before "More actions", in both designs: Reply, Archive, Delete and Snooze, and in the
 * glass row on a wide screen Forward after Reply. Everything else is in that menu or on a key. The classic row names
 * only Reply; the glass row, which is also the phone's bottom bar, names them all.
 */
export function ReaderTools(props: ReaderToolsProps) {
	const t = useT();
	const { glass, slot, fixedSlot, manageDisabled } = props;
	const archiveLabel = props.shortcutsEnabled ? t("Archive (e)") : t("Archive");
	return (
		<>
			{/* A draft is continued, never answered. */}
			{!props.draft && slot("reply", <ReplyTool {...props} />)}
			{props.forwardable && slot("forward", <ForwardTool {...props} />)}
			{slot(
				"archive",
				<Tooltip label={archiveLabel}>
					<Button
						type="button"
						variant="ghost"
						size="roundedSM"
						data-labelled={glass || undefined}
						aria-label={archiveLabel}
						disabled={manageDisabled || props.status === "archived"}
						onClick={() => props.onAction("archive")}
					>
						<Archive size={ICON} />
						<Label show={glass}>{t("Archive")}</Label>
					</Button>
				</Tooltip>,
			)}
			{fixedSlot(<DeleteTool {...props} />, "trash")}
			{props.snoozable &&
				slot(
					"snooze",
					<SnoozeToolbarButton
						messageId={props.messageId}
						snoozable
						labelled={glass}
						disabled={manageDisabled}
						iconSize={ICON}
					/>,
				)}
		</>
	);
}
