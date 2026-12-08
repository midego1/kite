"use client";

import clsx from "clsx";
import Link from "next/link";
import { useRef } from "react";
import { Archive, Mail, MailOpen } from "lucide-react";
import { ContactAvatar } from "@/components/contacts/contact-avatar";
import { Checkbox } from "@/components/ui/checkbox";
import { ScreenerRowControls } from "@/components/screener/screener-row-controls";
import { useGlassInbox } from "@/components/glass/use-glass-inbox";
import { splitEmailAddressList } from "@/lib/email/address";
import { setMessageDragData } from "@/lib/messages/drag-utils";
import { GlassMessageRow } from "./glass-message-row";
import { MessageListRowActions } from "./message-list-row-actions";
import { MessageNavigationProgress } from "./message-navigation";
import { RowActionsMenu } from "./row-actions-menu";
import { rowCheckboxHandlers } from "./message-range-selection-utils";
import { SendStateBadge } from "./send-state-badge";
import { ViaAccountChip } from "./via-account-chip";
import {
	AttachmentIndicator,
	MessageRowBadges,
	MessageRowParty,
	MessageRowPreview,
	MessageRowStar,
	UnreadDot,
} from "./message-row-parts";
import { getStackedRowDensity, getWideRowDensity } from "./reading-layout-utils";
import { SwipeableRow, type SwipeableRowHandle } from "./swipeable-row";
import type { MessageListRowProps } from "./types";
import { useMessageListRow } from "./use-message-list-row";
import { useRowLongPress } from "./use-row-long-press";
import { formatMessageListTimestamp, getMessagePartyClassName } from "./utils";
import { useT } from "@/lib/i18n/use-t";
import { t } from "@/lib/i18n/translator";

type RowState = ReturnType<typeof useMessageListRow>;
type RowViewProps = MessageListRowProps & { row: RowState };

function dragHandlers(row: RowState, dragMessageIds: string[]) {
	return {
		draggable: row.draggable,
		onDragStart: (event: React.DragEvent) => {
			if (row.draggable) setMessageDragData(event.dataTransfer, { messageIds: dragMessageIds });
		},
	};
}

function rowCheckboxLabel({ config, row }: Pick<RowViewProps, "config" | "row">) {
	return config.folder === "drafts"
		? t("Select draft {subject}", { subject: row.rowMessage.subject ?? t("(no subject)") })
		: t("Select message from {party}", { party: row.party });
}

/** The address whose avatar a row shows: the first recipient in Sent, otherwise the sender. */
function rowAvatarAddress(message: RowViewProps["message"], folder: string) {
	return folder === "sent" ? (splitEmailAddressList(message.toAddr)[0] ?? message.toAddr) : message.fromAddr;
}

/**
 * The avatar with its unread dot, which the selection checkbox replaces while selecting, selected, hovered or
 * focused (a finger gets neither, so it relies on "Select" or a long press instead).
 */
function RowAvatar({ showCheckbox, ...props }: RowViewProps & { showCheckbox: boolean }) {
	const { message, config, selected, row } = props;
	return (
		<span className="relative h-9 w-9 self-start">
			<ContactAvatar
				mailboxId={message.mailboxId}
				address={rowAvatarAddress(row.rowMessage, config.folder)}
				name={row.party}
				hasManagedAvatar={config.folder !== "sent" && message.fromContactHasAvatar}
				className={clsx(
					"h-9 w-9 text-sm",
					showCheckbox && "opacity-0",
					"group-hover:opacity-0 group-has-[:focus-visible]:opacity-0",
				)}
			/>
			{row.unread && !showCheckbox && (
				<span
					aria-hidden="true"
					className="absolute bottom-0 end-0 h-2.5 w-2.5 rounded-full bg-blue-500 ring-2 ring-[var(--color-white)] group-hover:opacity-0 group-has-[:focus-visible]:opacity-0"
				/>
			)}
			<span
				className={clsx(
					"absolute inset-0 flex items-center justify-center",
					!showCheckbox && "opacity-0",
					"group-hover:opacity-100 group-has-[:focus-visible]:opacity-100",
				)}
			>
				<Checkbox
					checked={selected}
					{...rowCheckboxHandlers(message.id, props.onSelectedChange)}
					// A fingertip needs a bigger target than a mouse pointer does; the 36px avatar slot this
					// replaces has the room for it.
					className="pointer-coarse:h-6 pointer-coarse:w-6"
					aria-label={rowCheckboxLabel(props)}
				/>
			</span>
		</span>
	);
}

/** The star in the row's bottom corner: shown when starred, on hover and with keyboard focus. */
function RowCornerStar({
	row,
	icon,
	hoverActions,
}: {
	row: RowState;
	icon: MessageListRowProps["config"]["icon"];
	hoverActions: boolean;
}) {
	if (!row.starToggle) return null;
	const Icon = icon;
	// With a mouse, hover actions carry the toggle in their pill; the corner then only marks a starred row at
	// rest, hidden once the pill shows. A coarse pointer never hovers the pill (RowActionsMenu's ⋯ covers it
	// instead), so it gets the same always-visible, toggleable corner star phones use below, at end-0, 44px —
	// `hoverActions` only decides which fine-pointer treatment applies, never whether touch gets a star at all.
	if (hoverActions)
		return (
			<>
				{row.starred && (
					<span
						aria-hidden="true"
						className="absolute bottom-1 end-1 group-hover:hidden group-has-[:focus-visible]:hidden pointer-coarse:hidden"
					>
						<Icon className="h-3.5 w-3.5 fill-amber-400 text-amber-400" />
					</span>
				)}
				<span className="absolute bottom-0 end-0 hidden pointer-coarse:block">
					<MessageRowStar starred={row.starred} compact icon={icon} onToggle={row.toggleStar} />
				</span>
			</>
		);
	return (
		<span
			className={clsx(
				"absolute bottom-0 end-0",
				!row.starred &&
					"opacity-0 group-hover:opacity-100 group-has-[:focus-visible]:opacity-100 pointer-coarse:opacity-100",
			)}
		>
			<MessageRowStar starred={row.starred} compact icon={icon} onToggle={row.toggleStar} />
		</span>
	);
}

/**
 * The second line of a stacked row: the subject, then the badges, a starred row's star and the mailbox label
 * flush right under the date.
 */
function StackedSubjectLine({ inlineStar, ...props }: RowViewProps & { inlineStar: boolean }) {
	const { config, row } = props;
	const Icon = config.icon;
	return (
		<span className="mt-0.5 flex items-center gap-2">
			<span
				dir="auto"
				className={clsx(
					"reading-font min-w-0 flex-1 truncate text-sm",
					// Keeps a few letters of the subject when the pill is wide: the pill shortens first.
					props.mailboxLabel && props.labels === "full" && "min-w-[4.5rem]",
					row.unread ? "text-neutral-700" : "text-neutral-500",
				)}
			>
				{row.rowMessage.subject ?? "(no subject)"}
			</span>
			<SendStateBadge message={row.rowMessage} />
			{props.labels !== "off" && <ViaAccountChip message={row.rowMessage} compact={props.labels !== "full"} />}
			<MessageRowBadges message={row.rowMessage} folder={config.folder} />
			{inlineStar && row.starToggle && row.starred && (
				<Icon
					aria-hidden="true"
					className="h-3.5 w-3.5 shrink-0 fill-amber-400 text-amber-400 group-hover:hidden group-has-[:focus-visible]:hidden"
				/>
			)}
			{props.mailboxLabel}
			{row.starToggle && !inlineStar && <span className="w-5 shrink-0" />}
		</span>
	);
}

/**
 * The row of the list beside a reading pane (and on phones), after Zero's: a round avatar carrying the unread
 * dot, the sender with the conversation count and the date, the subject as a muted second line and the badges
 * as small icons. The checkbox takes the avatar's place while selecting; it stays in the tab order and shows
 * when focused.
 */
function StackedMessageRow(props: RowViewProps & { longPress: ReturnType<typeof useRowLongPress> }) {
	const { message, config, selected, active = false, density = "default", hoverActions = true, row, longPress } = props;
	const stackedDensity = getStackedRowDensity(density);
	const showHoverActions = row.hasRowActions && hoverActions;
	const showCheckbox = props.selecting || selected;
	const Icon = config.icon;
	// With a mailbox label the pill sits flush right under the date, so a starred row's star moves in front of
	// it instead of into the corner (where it would cover the pill). Without hover actions (phones) the star is
	// a tap target in the corner, which keeps its own slot.
	const inlineStar = Boolean(props.mailboxLabel) && showHoverActions;
	return (
		<div
			data-message-row={message.id}
			role={row.hasRowActions ? undefined : "listitem"}
			className={clsx(
				"group relative mx-2 grid grid-cols-[36px_minmax(0,1fr)] items-center gap-x-3 rounded-lg px-3 transition-colors",
				stackedDensity.rowClassName,
				active || selected ? "bg-neutral-100" : "hover:bg-neutral-100/60",
				row.draggable && "cursor-grab active:cursor-grabbing",
			)}
			{...dragHandlers(row, props.dragMessageIds)}
			{...longPress.handlers}
		>
			<MessageNavigationProgress progress={row.navigation.progress} />
			<RowAvatar {...props} showCheckbox={showCheckbox} />
			<div className="relative min-w-0">
				<Link
					href={row.href}
					// The reader opens without the route's server payload (useOpenMessageHref), so it is never prefetched.
					prefetch={false}
					onClick={row.onNavigate}
					onMouseDown={row.onMouseDown}
					aria-current={active ? "true" : undefined}
					// A long press selects the row; iOS's own link callout (copy, open in new tab) would otherwise show first.
					className={clsx(
						"block min-w-0 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 [-webkit-touch-callout:none]",
						// Reserved on every line, not overlaid on just one: RowActionsMenu's ⋯ (and the star beside
						// it, when the row has one) sit at the bottom-end corner on a coarse pointer, floating over
						// whichever line ends up last (the preview, usually). Reserving only the top line, where
						// the corner's old hover pill sat, left the bottom lines to run underneath them.
						row.hasRowActions && (row.starToggle ? "pointer-coarse:pe-24" : "pointer-coarse:pe-11"),
					)}
				>
					<span
						className={clsx(
							"flex items-baseline justify-between gap-3",
							showHoverActions && "group-hover:pe-[9.25rem] group-has-[:focus-visible]:pe-[9.25rem]",
						)}
					>
						<MessageRowParty
							party={row.party}
							unread={row.unread}
							threadCount={message.threadCount}
							suggestions={message.agentSuggestions}
							className={clsx("min-w-0 truncate text-sm", getMessagePartyClassName(row.rowMessage, config.folder))}
							countClassName="font-normal"
						/>
						<span
							className={clsx(
								"flex shrink-0 items-baseline gap-1.5",
								showHoverActions && "group-hover:hidden group-has-[:focus-visible]:hidden",
							)}
						>
							<AttachmentIndicator message={message} />
							<time dateTime={message.createdAt} className="text-xs text-neutral-500">
								{formatMessageListTimestamp(message.createdAt)}
							</time>
						</span>
					</span>
					<StackedSubjectLine {...props} inlineStar={inlineStar} />
					{/* A one-line summary shows even where the density leaves the plain preview out: it is the row's gist. */}
					{(stackedDensity.showPreview || row.line) && (
						<span dir="auto" className="reading-font mt-0.5 block truncate text-xs text-neutral-500">
							<MessageRowPreview preview={row.preview} line={row.line} />
						</span>
					)}
				</Link>
				{!inlineStar && <RowCornerStar row={row} icon={Icon} hoverActions={showHoverActions} />}
				<ScreenerRowControls message={row.rowMessage} compact />
				{row.hasRowActions && <StackedRowActionControls row={row} icon={Icon} showHoverActions={showHoverActions} />}
			</div>
		</div>
	);
}

/** A mouse gets the hover pill; a coarse pointer gets the always-on ⋯ button and its sheet instead (both below). */
function StackedRowActionControls({
	row,
	icon: Icon,
	showHoverActions,
}: {
	row: RowState;
	icon: MessageListRowProps["config"]["icon"];
	showHoverActions: boolean;
}) {
	return (
		<>
			<MessageListRowActions
				message={row.rowMessage}
				onAction={row.runRowAction}
				compact
				star={
					showHoverActions && row.starToggle
						? { starred: row.starred, icon: Icon, onToggle: row.toggleStar }
						: undefined
				}
				hoverReveal={showHoverActions}
			/>
			{/* A coarse pointer never hovers: the ⋯ button and its sheet cover every action instead
			(docs/foldable-layout.md#touch-reachability). Always on, regardless of hoverReveal above. */}
			<RowActionsMenu
				message={row.rowMessage}
				party={row.party}
				onAction={row.runRowAction}
				star={row.starToggle ? { starred: row.starred, icon: Icon, onToggle: row.toggleStar } : undefined}
				compact
			/>
		</>
	);
}

/**
 * The mailbox and connected account markers of a single-line row. The compact markers come first, left of the subject:
 * the row's hover actions cover the right end, where the markers could then not be hovered for their names. They sit
 * above the link's overlay for the same reason. The text chips stay at the right, as they always were.
 */
function RowMarkers({ placement, ...props }: RowViewProps & { placement: "leading" | "trailing" }) {
	const leading = props.labels !== "full" && props.labels !== "off";
	if (leading !== (placement === "leading")) return null;
	const markers = (
		<>
			{props.labels !== "off" && <ViaAccountChip message={props.row.rowMessage} compact={props.labels !== "full"} />}
			{props.mailboxLabel}
		</>
	);
	if (!leading) return markers;
	// Rows without the link icon keep its place while others in the list have it, so the subjects stay in one column.
	const gap = props.viaSlot && !props.row.rowMessage.via && (
		<span aria-hidden className="inline-block h-4 w-3.5 shrink-0" />
	);
	// Above the link's overlay, so a click on a marker is no longer the overlay's: it opens the row like a click anywhere
	// else on it (the link stays the row's one keyboard stop).
	return (
		<span
			className="relative z-10 flex shrink-0 items-center gap-2"
			onClick={(event) =>
				event.currentTarget.closest("[data-message-row]")?.querySelector<HTMLElement>("a[href]")?.click()
			}
		>
			{gap}
			{markers}
		</span>
	);
}

/** The single-line row of a full-width list. */
function WideMessageRow(props: RowViewProps & { longPress: ReturnType<typeof useRowLongPress> }) {
	const { message, config, selected, active = false, density = "default", row, longPress } = props;
	const Icon = config.icon;
	return (
		<div
			data-message-row={message.id}
			role="listitem"
			className={clsx(
				"group relative mx-2 grid grid-cols-[24px_32px_28px_minmax(140px,240px)_1fr_auto] items-center gap-3 rounded-lg px-4 text-start text-sm hover:z-10 hover:bg-neutral-100/70 has-[a:focus-visible]:ring-2 has-[a:focus-visible]:ring-inset has-[a:focus-visible]:ring-blue-600",
				getWideRowDensity(density).rowClassName,
				(active || selected) && "bg-blue-50 hover:bg-blue-50",
				row.draggable && "cursor-grab active:cursor-grabbing",
			)}
			{...dragHandlers(row, props.dragMessageIds)}
			{...longPress.handlers}
		>
			<MessageNavigationProgress progress={row.navigation.progress} />
			<Checkbox
				checked={selected}
				{...rowCheckboxHandlers(message.id, props.onSelectedChange)}
				// As in the stacked rows, checkboxes show while selecting, on hover and with keyboard focus; the
				// bigger pointer-coarse size still fits this column, which is sized for it.
				className={clsx(
					"relative z-10 pointer-coarse:h-6 pointer-coarse:w-6",
					!props.selecting && !selected && "opacity-0 group-hover:opacity-100 focus-visible:opacity-100",
				)}
				aria-label={rowCheckboxLabel(props)}
			/>
			{row.starToggle ? (
				<MessageRowStar starred={row.starred} compact={false} icon={Icon} onToggle={row.toggleStar} />
			) : (
				<Icon className="h-4 w-4 text-neutral-300" />
			)}
			<ContactAvatar
				mailboxId={message.mailboxId}
				address={rowAvatarAddress(row.rowMessage, config.folder)}
				name={row.party}
				hasManagedAvatar={config.folder !== "sent" && message.fromContactHasAvatar}
				className="h-7 w-7 text-xs"
			/>
			<span className="flex min-w-0 items-center gap-1.5">
				<MessageRowParty
					party={row.party}
					unread={row.unread}
					threadCount={message.threadCount}
					suggestions={message.agentSuggestions}
					className={getMessagePartyClassName(row.rowMessage, config.folder)}
					countClassName=""
				/>
				<UnreadDot unread={row.unread} />
			</span>
			<span className="flex min-w-0 items-center gap-2 text-neutral-700">
				<RowMarkers {...props} row={row} placement="leading" />
				{/* The overlay stretches the link over the whole row, so a click anywhere opens the message
				while the row has one keyboard stop; the checkbox, star and hover actions sit above it. */}
				{/* Keeps a few letters of the subject when a text chip is wide: the chip shortens first. The small compact
				markers need no such guard, and on a narrow list the subject gives way to them. */}
				<span className={clsx("flex-1 truncate", props.labels === "full" ? "min-w-[4.5rem]" : "min-w-0")}>
					<ScreenerRowControls message={row.rowMessage} />
					<Link
						href={row.href}
						prefetch={false}
						onClick={config.folder === "drafts" ? row.onSelectClick : row.onNavigate}
						onMouseDown={row.onMouseDown}
						aria-current={active ? "true" : undefined}
						// A long press selects the row; iOS's own link callout (copy, open in new tab) would otherwise show first.
						className="after:absolute after:inset-0 focus-visible:outline-none [-webkit-touch-callout:none]"
					>
						<span dir="auto" className={clsx("reading-font", row.unread && "font-medium text-neutral-900")}>
							{row.rowMessage.subject ?? "(no subject)"}
						</span>
						{/* The separator stays outside the isolated preview: with a line in the other direction than the
						subject (an Arabic line under an English subject, or the reverse) it would otherwise follow the
						line's direction and end up at the far end of the row. */}
						<span className="reading-font text-neutral-500">
							{" "}
							-{" "}
							<span dir="auto">
								<MessageRowPreview preview={row.preview} line={row.line} />
							</span>
						</span>
					</Link>
				</span>
				<SendStateBadge message={row.rowMessage} />
				<RowMarkers {...props} row={row} placement="trailing" />
			</span>
			<span
				className={clsx(
					"flex min-w-[96px] items-baseline justify-end gap-1.5",
					// Reserved, not overlaid, and only for a mouse: the hover pill floats here, so the date steps
					// aside on hover. A coarse pointer never hovers and the date always stays (its ⋯ button is a
					// reserved corner of its own, see pe-11 below), which is also the fix for it having been
					// permanently hidden here before.
					row.hasRowActions && "group-hover:opacity-0",
					row.hasRowActions && "pointer-coarse:pe-11",
				)}
			>
				<AttachmentIndicator message={message} />
				<time
					dateTime={message.createdAt}
					className={clsx(
						"whitespace-nowrap text-end text-xs",
						row.unread ? "font-medium text-neutral-900" : "text-neutral-500",
					)}
				>
					{formatMessageListTimestamp(message.createdAt)}
				</time>
			</span>
			{row.hasRowActions && (
				<>
					<MessageListRowActions message={row.rowMessage} onAction={row.runRowAction} />
					{/* No star prop: the wide row already has its own always-tappable star column (MessageRowStar
					above), on every pointer type, so the sheet does not need to repeat it. */}
					<RowActionsMenu message={row.rowMessage} party={row.party} onAction={row.runRowAction} />
				</>
			)}
		</div>
	);
}

/**
 * One message (or conversation) in a folder list; in the stacked list, and in the glass list on a phone or beside the
 * reader, a swipe marks it read or archives it.
 */
export function MessageListRow(props: MessageListRowProps) {
	const t = useT();
	const row = useMessageListRow(props);
	// A swipe that captures the pointer cancels a pending long press (onDragStart below); the long press firing
	// first must just as surely disarm the swipe, since the same still-touching finger moving on from there
	// would otherwise read as the start of one and can trigger it on release.
	const swipeRef = useRef<SwipeableRowHandle>(null);
	// Lifted above the stacked/wide split so a swipe that captures the pointer (SwipeableRow, below) can cancel
	// the same long-press instance the row renders with, not one it could never reach from outside.
	const longPress = useRowLongPress(() => {
		swipeRef.current?.cancel();
		props.onLongPressSelect?.(props.message.id);
	});
	const glass = useGlassInbox();
	const { compact = false, config } = props;
	const wide = !compact || config.folder === "drafts";
	if (wide && !glass) return <WideMessageRow {...props} row={row} longPress={longPress} />;
	const swipeable = !wide && row.hasRowActions && !props.lane;
	const stacked = glass ? (
		<GlassMessageRow {...props} row={row} longPress={longPress} swipeable={swipeable} />
	) : (
		<StackedMessageRow {...props} row={row} longPress={longPress} />
	);
	if (!swipeable) return stacked;
	return (
		<SwipeableRow
			ref={swipeRef}
			role="listitem"
			surfaceClassName={glass ? "glass-swipe-surface" : undefined}
			onDragStart={longPress.cancel}
			startAction={{
				label: row.read ? t("Mark unread") : t("Mark read"),
				icon: row.read ? Mail : MailOpen,
				className: "bg-blue-600",
				onTrigger: () => void row.runRowAction(row.read ? "unread" : "read"),
			}}
			endAction={{
				label: t("Archive"),
				icon: Archive,
				className: "bg-emerald-600",
				onTrigger: () => void row.runRowAction("archive"),
			}}
		>
			{stacked}
		</SwipeableRow>
	);
}
