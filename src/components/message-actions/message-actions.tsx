"use client";

import { createElement, useState, useCallback, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import * as Popover from "@radix-ui/react-popover";
import { FileCode2, Sparkles, MoreVertical } from "lucide-react";
import { MessageTranslateItem } from "@/components/messages/message-translate-item";
import { MessageSourceDialog } from "@/components/messages/message-source-dialog";
import { useMessageListHref } from "@/components/messages/message-detail-navigation";
import { useRowMessageIds } from "@/components/messages/open-row-context";
import { useListSelectionCount } from "@/components/messages/list-selection-context";
import { SnoozeMenuItem } from "@/components/messages/snooze-picker";
import { printShortcutAction } from "@/components/messages/print/print-actions";
import { PrintMenuItems } from "@/components/messages/print/print-menu-items";
import { useMessageMenuSlots } from "./message-menu-slots";
import { GlassReaderTools } from "./glass-reader-tools";
import { ClassicReaderTools, ClassicTrashButton } from "./classic-reader-tools";
import { useGlassReaderMode } from "./use-glass-reader-mode";
import type { ReaderToolsProps } from "./reader-tools-types";
import { confirmReportPhishing } from "@/components/messages/phishing-report";
import { confirmReportSpam } from "@/components/messages/spam-report";
import { messageShortcuts, reachableMessageShortcuts } from "./message-shortcuts";
import { useMessageReply } from "./use-message-reply";
import { useReadOnlyMail } from "./use-read-only-mail";
import { useReaderPaletteSource } from "./use-reader-palette-source";
import { useReaderActionState } from "./use-reader-action-state";
import { ToolbarFolderButtons } from "./message-toolbar-menus";
import { readerInlineActionIds, toolbarNotesLabel } from "./reader-toolbar-overflow-utils";
import { useReaderToolbarOverflow } from "./use-reader-toolbar-overflow";
import {
	MORE_ITEM_CLASS,
	NotesMoreItem,
	NotesToolbarSlot,
	ReaderMoreLeadItems,
	ReaderSenderItems,
	ToolbarSlot,
} from "./reader-toolbar-parts";
import { useIsMobile } from "@/components/sidebar-mobile-utils";
import { useHotkeys, useShortcuts } from "@/components/shortcuts";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import type { BulkMessageAction } from "@/app/api/messages/bulk/types";
import type { MessageActionsProps } from "./types";
import {
	getPermanentDeleteConfirmText,
	PartialDeleteError,
	supportsPermanentDelete,
} from "@/lib/messages/permanent-delete-utils";
import {
	confirmTrashWithoutUnsubscribe,
	blockMessageContact,
	createTrashSenderRule,
	getMessageBackHref,
	getMoveMessageActions,
	movesMessageOutOfList,
	openUnsubscribeUrl,
	runSingleMessageAction,
} from "./utils";
import { announceOneClickFailure, runOneClickUnsubscribe } from "@/components/messages/one-click-unsubscribe";
import { requestConfirmation } from "@/components/ui/confirm-dialog-utils";
import { useT } from "@/lib/i18n/use-t";

export function MessageActions(props: MessageActionsProps) {
	const {
		messageId,
		mailboxId,
		senderAddress,
		direction,
		status,
		read,
		unsubscribeUrl,
		mailingList,
		subject,
		bodyText,
		ownAddress,
		ownAddresses = [],
		message,
		messageMeta,
		bodyHtml,
		onSummarizeMessage,
		translate,
		print,
		notes,
		actionState,
	} = props;
	const t = useT();
	const router = useRouter();
	const isMobile = useIsMobile();
	const { shortcutsEnabled } = useShortcuts();
	const ownActionState = useReaderActionState();
	const { pendingAction, setPendingAction, error, setError } = actionState ?? ownActionState;
	const [moreOpen, setMoreOpen] = useState(false);
	const [sourceOpen, setSourceOpen] = useState(false);
	const [snoozeExpanded, setSnoozeExpanded] = useState(false);
	const moduleSlots = useMessageMenuSlots({ messageId, mailboxId }, moreOpen, () => setMoreOpen(false));
	const layoutListHref = useMessageListHref();
	const listHref = layoutListHref ?? getMessageBackHref(direction, status);
	// Inside a folder layout the layout closes the reader once the message leaves the list
	// (useLeaveOpenMessage); elsewhere the reader goes back to the list itself.
	const leaveReader = useCallback(() => {
		if (!layoutListHref) router.push(listHref);
	}, [layoutListHref, listHref, router]);
	// A move takes what the open message's row stands for: in conversation view, its conversation in this list.
	const rowMessageIds = useRowMessageIds();

	const runUnguarded = useCallback(
		async (action: BulkMessageAction, folderId?: string) => {
			setMoreOpen(false);
			const rowIds = rowMessageIds(messageId);
			// Reporting trains the filter and cannot be fully undone, so every route to it asks first.
			if (action === "spam" && !(await confirmReportSpam(rowIds.length))) return;
			setPendingAction(action);
			setError(null);
			try {
				await runSingleMessageAction(messageId, action, folderId, rowIds, { fromReader: true });
				if (movesMessageOutOfList(action)) leaveReader();
				else router.refresh();
			} catch {
				setError(t("Could not update message"));
			} finally {
				setPendingAction(null);
			}
		},
		[messageId, leaveReader, router, rowMessageIds, setPendingAction, setError],
	);

	// In Trash and Spam the delete button removes the message for good instead of
	// being a no-op, after the user confirms.
	const canDeleteForever = supportsPermanentDelete(status);
	const deleteForever = useCallback(async () => {
		if (
			!(await requestConfirmation({
				title: t("Delete forever?"),
				description: getPermanentDeleteConfirmText(1),
				confirmLabel: t("Delete forever"),
			}))
		)
			return;
		setMoreOpen(false);
		setPendingAction("delete");
		setError(null);
		try {
			await runSingleMessageAction(messageId, "delete", undefined, undefined, { fromReader: true });
			leaveReader();
		} catch (deleteError) {
			setError(deleteError instanceof PartialDeleteError ? deleteError.message : t("Could not delete message"));
			setPendingAction(null);
		}
	}, [messageId, leaveReader, t]);
	const onTrashClick = () => (canDeleteForever ? void deleteForever() : void runAction("trash"));
	const trashLabel = canDeleteForever ? t("Delete forever") : t("Move to trash");

	const replyActions = useMessageReply({
		mailboxId,
		senderAddress,
		direction,
		subject,
		bodyText,
		bodyHtml,
		ownAddress,
		ownAddresses,
		message,
		messageMeta,
	});
	const { glass, draft, canReplyAll, handleReply, close, editDraft } = useGlassReaderMode({
		messageId,
		status,
		listHref: layoutListHref,
		replyActions,
	});
	const { canForward } = replyActions;
	const handleForward = replyActions.forward;
	const disabled = pendingAction !== null || replyActions.pending !== null;
	// Mail the user may only read is never answered or forwarded; useMessageReply says so if a key asks.
	const answerDisabled = disabled || replyActions.cannotAnswer;
	// Read-only shared mail can be read and marked read, never moved or deleted; the server agrees.
	const { manageDisabled, archiveDisabled, guard } = useReadOnlyMail(mailboxId, { disabled, status });
	const runAction = guard(runUnguarded);

	async function onUnsubscribe() {
		setMoreOpen(false);
		setError(null);
		if (mailingList?.oneClick) {
			announceOneClickFailure(await runOneClickUnsubscribe(messageId, unsubscribeUrl ?? null));
			return;
		}
		if (unsubscribeUrl) {
			openUnsubscribeUrl(unsubscribeUrl);
			return;
		}

		if (!(await confirmTrashWithoutUnsubscribe())) return;
		setPendingAction("unsubscribe");
		if (!mailboxId) {
			setError(t("Could not create trash rule"));
			setPendingAction(null);
			return;
		}

		try {
			await createTrashSenderRule({ mailboxId, senderAddress });
			await runAction("trash");
		} catch {
			setError(t("Could not create trash rule"));
			setPendingAction(null);
		}
	}

	const shortcuts = messageShortcuts({
		status,
		direction,
		runAction,
		handleReply,
		forward: handleForward,
		canReplyAll,
		back: () => router.back(),
		close,
		print: printShortcutAction(print),
	});
	const listSelectionCount = useListSelectionCount();
	useHotkeys(reachableMessageShortcuts(shortcuts, listSelectionCount), { enabled: shortcutsEnabled });

	async function onBlockContact() {
		setMoreOpen(false);
		setError(null);
		if (!mailboxId) {
			setError(t("Could not block contact"));
			return;
		}

		setPendingAction("block");
		try {
			await blockMessageContact({ mailboxId, senderAddress });
			await runSingleMessageAction(messageId, "trash", undefined, rowMessageIds(messageId));
			leaveReader();
		} catch (blockError) {
			setError(blockError instanceof Error ? blockError.message : t("Could not block contact"));
		} finally {
			setPendingAction(null);
		}
	}

	const reportPhishing = async () => {
		setMoreOpen(false);
		if (await confirmReportPhishing(rowMessageIds(messageId).length)) await runAction("phishing");
	};
	const shownError = error ?? replyActions.error;
	const moveActions = getMoveMessageActions(status, direction);

	const snoozable = direction === "inbound" && status === "received";
	useReaderPaletteSource(
		props,
		{
			busy: disabled,
			readOnly: manageDisabled && !disabled,
			cannotAnswer: replyActions.cannotAnswer,
			canReplyAll,
			canForward,
			glass,
			listSelectionCount,
			moduleSlots: moduleSlots.slots,
		},
		{
			editDraft,
			reply: (mode) => void handleReply(mode),
			forward: () => void handleForward(),
			run: (action, folderId) => void runAction(action, folderId),
			trash: onTrashClick,
			unsubscribe: () => void onUnsubscribe(),
			block: () => void onBlockContact(),
			reportPhishing: () => void reportPhishing(),
			showOriginal: () => setSourceOpen(true),
			openModuleSlot: moduleSlots.open,
			moveActions,
		},
	);
	const replyAllLabel = t("Reply all");
	// Priority order: what is dropped first is last. Whatever does not fit moves into "More actions".
	const inlineIds = readerInlineActionIds({ isMobile, canReplyAll, snoozable, notes: !!notes, glass, draft });
	const { rootRef, visibleIds } = useReaderToolbarOverflow(
		inlineIds,
		[isMobile, inlineIds.join(), replyAllLabel, read, shownError ?? "", toolbarNotesLabel(notes)].join("|"),
	);
	const overflowed = (id: string) => inlineIds.includes(id) && !visibleIds.has(id);
	const slot = (id: string, node: ReactNode) => (
		<ToolbarSlot id={id} visible={visibleIds.has(id)}>
			{node}
		</ToolbarSlot>
	);
	const fixedSlot = (node: ReactNode) => <ToolbarSlot fixed>{node}</ToolbarSlot>;
	const tools: ReaderToolsProps = {
		isMobile,
		shortcutsEnabled,
		slot,
		fixedSlot,
		draft,
		canReplyAll,
		answerDisabled,
		onReply: (mode) => void handleReply(mode),
		messageId,
		mailboxId,
		status,
		direction,
		read,
		disabled,
		manageDisabled,
		snoozable,
		moveActions,
		onAction: (action, folderId) => void runAction(action, folderId),
		trash: { forever: canDeleteForever, label: trashLabel, run: onTrashClick },
		notes: <NotesToolbarSlot notes={notes} visible={visibleIds.has("notes")} />,
	};

	return (
		<div
			ref={rootRef}
			className="reader-toolbar relative flex min-w-0 items-center gap-1 text-neutral-600 max-md:flex-1 md:gap-1.5"
		>
			{/* One row at every width: the actions that do not fit move into "More actions" (use-reader-toolbar-
			overflow.ts) instead of wrapping onto a second line, which is what growing the header did when this
			row's flex-basis let it shrink below its content. No `overflow` here either: that makes this div a
			clipping boundary Radix's Popper measures itself against, which puts the Move-to/Snooze menus in
			the wrong place. */}
			{shownError && (
				<span
					role="alert"
					data-overflow-lead
					title={shownError}
					className="min-w-0 max-w-40 truncate text-xs text-red-600"
				>
					{shownError}
				</span>
			)}

			{createElement(glass ? GlassReaderTools : ClassicReaderTools, tools)}
			<Popover.Root
				open={moreOpen}
				onOpenChange={(open) => {
					setSnoozeExpanded(false);
					setMoreOpen(open);
				}}
			>
				{fixedSlot(
					<Tooltip label={moreOpen ? null : t("More actions")}>
						<Popover.Trigger asChild>
							<Button type="button" variant="ghost" size="roundedSM" aria-label={t("More actions")} disabled={disabled}>
								<MoreVertical size={iconSize} />
							</Button>
						</Popover.Trigger>
					</Tooltip>,
				)}
				<Popover.Portal>
					<Popover.Content
						align="end"
						sideOffset={4}
						collisionPadding={8}
						aria-label={t("More actions")}
						className="z-50 max-h-(--radix-popover-content-available-height) w-54 overflow-y-auto rounded-xl border border-neutral-200 bg-white p-2 shadow-lg has-[[data-snooze-expanded=true]]:w-72"
					>
						<ReaderMoreLeadItems
							isMobile={isMobile}
							glass={glass}
							overflowed={overflowed}
							canReplyAll={canReplyAll}
							canForward={canForward}
							read={read}
							disabled={disabled}
							answerDisabled={answerDisabled}
							archiveDisabled={archiveDisabled}
							spamDisabled={manageDisabled || status === "spam" || direction !== "inbound"}
							onReply={(mode) => {
								setMoreOpen(false);
								void handleReply(mode);
							}}
							onForward={() => {
								setMoreOpen(false);
								void handleForward();
							}}
							onAction={(action) => void runAction(action)}
						/>
						<NotesMoreItem notes={notes} overflowed={overflowed("notes")} onSelect={() => setMoreOpen(false)} />
						{direction === "inbound" && status === "received" && (
							<SnoozeMenuItem
								messageId={messageId}
								expanded={snoozeExpanded}
								onExpandedChange={setSnoozeExpanded}
								onSnoozed={() => setMoreOpen(false)}
							/>
						)}
						{direction === "inbound" && (
							<ReaderSenderItems
								manageDisabled={manageDisabled}
								hasUnsubscribeUrl={!!unsubscribeUrl}
								trashed={status === "trash"}
								onUnsubscribe={() => void onUnsubscribe()}
								onBlock={() => void onBlockContact()}
								onReportPhishing={() => void reportPhishing()}
							/>
						)}
						{onSummarizeMessage && (
							<button
								type="button"
								className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-start text-sm text-neutral-700 hover:bg-neutral-100 pointer-coarse:py-3"
								onClick={() => {
									setMoreOpen(false);
									onSummarizeMessage();
								}}
							>
								<Sparkles className="h-4 w-4" />
								{t("Summarize this message")}
							</button>
						)}
						{translate && <MessageTranslateItem menu={translate} onClose={() => setMoreOpen(false)} />}
						<button
							type="button"
							className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-start text-sm text-neutral-700 hover:bg-neutral-100 pointer-coarse:py-3"
							onClick={() => {
								setMoreOpen(false);
								setSourceOpen(true);
							}}
						>
							<FileCode2 className="h-4 w-4" />
							{t("Show original")}
						</button>
						<PrintMenuItems print={print} onSelect={() => setMoreOpen(false)} />
						<hr className="my-1 border-neutral-100" />
						{moduleSlots.items}
						<p className="mt-1 px-3 pb-1 pt-2 text-sm font-medium text-neutral-500">{t("Move to")}</p>
						{moveActions.map((item) => (
							<button
								key={item.action}
								type="button"
								className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-start text-sm text-neutral-700 hover:bg-neutral-100 pointer-coarse:py-3 disabled:cursor-not-allowed disabled:text-neutral-400 disabled:hover:bg-transparent"
								disabled={manageDisabled}
								onClick={() => void runAction(item.action)}
							>
								{createElement(item.icon, { size: 16 })}
								{item.label}
							</button>
						))}
						{overflowed("move") && (
							<ToolbarFolderButtons
								disabled={manageDisabled}
								mailboxId={mailboxId}
								onMove={(folderId) => void runAction("folder", folderId)}
								className={MORE_ITEM_CLASS}
							/>
						)}
					</Popover.Content>
				</Popover.Portal>
			</Popover.Root>
			{!glass && <ClassicTrashButton {...tools} />}
			<MessageSourceDialog messageId={messageId} open={sourceOpen} onOpenChange={setSourceOpen} />
			{moduleSlots.overlays}
		</div>
	);
}

const iconSize = 16;
