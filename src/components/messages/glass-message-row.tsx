"use client";

import clsx from "clsx";
import Link from "next/link";
import { Star } from "lucide-react";
import { SuggestionBadge } from "@/components/agent/suggestion-badge";
import { ScreenerRowControls } from "@/components/screener/screener-row-controls";
import { Checkbox } from "@/components/ui/checkbox";
import { Tooltip } from "@/components/ui/tooltip";
import { setMessageDragData } from "@/lib/messages/drag-utils";
import { useT } from "@/lib/i18n/use-t";
import { GlassSheetMailboxTag } from "./glass-mailbox-tag";
import { GlassReadMark } from "./glass-read-mark";
import { readMarkLabel, rowReadCounts } from "./glass-row-utils";
import { MessageListRowActions } from "./message-list-row-actions";
import { MessageNavigationProgress } from "./message-navigation";
import { rowCheckboxHandlers } from "./message-range-selection-utils";
import { AttachmentIndicator, MessageRowBadges, MessageRowPreview } from "./message-row-parts";
import { RowActionsMenu } from "./row-actions-menu";
import { SendStateBadge } from "./send-state-badge";
import type { MessageListRowProps } from "./types";
import type { useMessageListRow } from "./use-message-list-row";
import type { useRowLongPress } from "./use-row-long-press";
import { formatMessageListTimestamp } from "./utils";
import { ViaAccountChip } from "./via-account-chip";

type GlassMessageRowProps = MessageListRowProps & {
	row: ReturnType<typeof useMessageListRow>;
	longPress: ReturnType<typeof useRowLongPress>;
	/** The swipe wrapper around the row is its list item then. */
	swipeable: boolean;
};

/** The sender (or recipients), the conversation's message count and what automatic reading suggests. */
function RowFrom({ row, message, config }: GlassMessageRowProps) {
	const t = useT();
	const total = message.threadCount ?? 1;
	return (
		<span className="glass-row-from">
			<span dir="auto" className={clsx("glass-row-name reading-font", config.folder === "drafts" && "is-draft")}>
				{row.party}
			</span>
			{total > 1 && (
				<span className="glass-row-count">
					<span aria-hidden="true">{total}</span>
					<span className="sr-only">{t("{count, plural, one {# message} other {# messages}}", { count: total })}</span>
				</span>
			)}
			<SuggestionBadge suggestions={message.agentSuggestions} />
		</span>
	);
}

/** The row's one link: read mark, sender, flags, time, subject and preview, and the mailbox. */
function RowLink(props: GlassMessageRowProps) {
	const t = useT();
	const { message, config, row, active = false, labels } = props;
	const counts = rowReadCounts(row.rowMessage);
	return (
		<Link
			href={row.href}
			// The reader opens without the route's server payload (useOpenMessageHref), so it is never prefetched.
			prefetch={false}
			onClick={config.folder === "drafts" ? row.onSelectClick : row.onNavigate}
			onMouseDown={row.onMouseDown}
			aria-current={active ? "true" : undefined}
			// A long press selects the row; iOS's own link callout (copy, open in new tab) would otherwise show first.
			className="glass-row-link [-webkit-touch-callout:none]"
		>
			<GlassReadMark {...counts} />
			<span className="sr-only">{readMarkLabel(counts.unread, counts.total)} </span>
			<RowFrom {...props} />
			<span className="glass-row-line">
				<span className="glass-row-text">
					<span dir="auto" className="glass-row-subject reading-font">
						{row.rowMessage.subject ?? t("(no subject)")}
					</span>{" "}
					<span dir="auto" className="glass-row-preview reading-font">
						<MessageRowPreview preview={row.preview} line={row.line} />
					</span>
				</span>
				{props.mailboxLabel}
			</span>
			<span className="glass-row-flags">
				{row.starred && (
					<>
						<Star aria-hidden="true" className="glass-row-starred" />
						<span className="sr-only">{t("Starred")}</span>
					</>
				)}
				<SendStateBadge message={row.rowMessage} />
				{labels !== "off" && <ViaAccountChip message={row.rowMessage} compact />}
				<MessageRowBadges message={row.rowMessage} folder={config.folder} />
				<AttachmentIndicator message={message} />
			</span>
			<time dateTime={message.createdAt} className="glass-row-when">
				{formatMessageListTimestamp(message.createdAt)}
			</time>
		</Link>
	);
}

/** The checkbox in the read mark's place while selecting, on hover and with keyboard focus. */
function RowCheck({ message, config, row, selected, onSelectedChange }: GlassMessageRowProps) {
	const t = useT();
	return (
		<span className="glass-row-check">
			<Checkbox
				checked={selected}
				{...rowCheckboxHandlers(message.id, onSelectedChange)}
				className="pointer-coarse:h-6 pointer-coarse:w-6"
				aria-label={
					config.folder === "drafts"
						? t("Select draft {subject}", { subject: row.rowMessage.subject ?? t("(no subject)") })
						: t("Select message from {party}", { party: row.party })
				}
			/>
		</span>
	);
}

/** The star of a row without the hover buttons, which have it otherwise; a finger finds it in the ⋯ sheet first. */
function RowStar({ row }: Pick<GlassMessageRowProps, "row">) {
	const t = useT();
	return (
		<Tooltip label={row.starred ? t("Unstar") : t("Star")} className="glass-row-star-slot">
			<button
				type="button"
				className="glass-row-star"
				data-row-star=""
				onClick={row.toggleStar}
				aria-label={t("Star")}
				aria-pressed={row.starred}
			>
				<Star aria-hidden="true" data-starred={row.starred ? "" : undefined} />
			</button>
		</Tooltip>
	);
}

/** The star and the row's actions: the pill of buttons on hover and with the focus in the row, or the ⋯ sheet. */
function RowTools({ message, mailboxLabel, row, pill }: GlassMessageRowProps & { pill: boolean }) {
	const star = row.starToggle ? { starred: row.starred, icon: Star, onToggle: row.toggleStar } : undefined;
	return (
		<>
			{pill && (
				<MessageListRowActions
					message={row.rowMessage}
					onAction={row.runRowAction}
					star={star}
					compact
					className="glass-row-pill"
				/>
			)}
			{/* A coarse pointer never hovers: the ⋯ button and its sheet cover every action instead. */}
			{row.hasRowActions && (
				<RowActionsMenu
					message={row.rowMessage}
					party={row.party}
					onAction={row.runRowAction}
					// The row cuts a long name off; the sheet has all of it.
					mailbox={mailboxLabel ? <GlassSheetMailboxTag mailboxId={message.mailboxId} /> : null}
					star={star}
					compact
					className="glass-row-more"
				/>
			)}
			{star && !pill && <RowStar row={row} />}
		</>
	);
}

/** One message or conversation as a glass row, on one to three lines by the list's width and the lines setting. */
export function GlassMessageRow(props: GlassMessageRowProps) {
	const { message, selected, active = false, density = "default", hoverActions = true, row, longPress } = props;
	const pill = row.hasRowActions && hoverActions;
	return (
		<div
			data-message-row={message.id}
			// Not `data-density`: that one is the scroll container's, and there is one of it.
			data-row-density={density}
			data-lane-row={props.lane ? "" : undefined}
			data-unread={row.unread ? "" : undefined}
			data-open={active ? "" : undefined}
			data-selected={selected ? "" : undefined}
			data-checking={props.selecting || selected ? "" : undefined}
			data-actions={row.hasRowActions ? "" : undefined}
			data-tools={pill || row.starToggle ? "" : undefined}
			role={props.swipeable ? undefined : "listitem"}
			className={clsx("glass-row glass-list-row group", row.draggable && "cursor-grab active:cursor-grabbing")}
			draggable={row.draggable}
			onDragStart={(event) => {
				if (row.draggable) setMessageDragData(event.dataTransfer, { messageIds: props.dragMessageIds });
			}}
			{...longPress.handlers}
		>
			<MessageNavigationProgress progress={row.navigation.progress} />
			{/* In reading order, which Left and Right follow: checkbox, link, star and actions. */}
			{!props.lane && <RowCheck {...props} />}
			<div className="glass-row-main">
				<RowLink {...props} />
				<ScreenerRowControls message={row.rowMessage} compact />
			</div>
			<RowTools {...props} pill={pill} />
		</div>
	);
}
