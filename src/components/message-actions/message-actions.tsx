"use client";

import { useState, useCallback, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import * as Popover from "@radix-ui/react-popover";
import { MoreVertical } from "lucide-react";
import { MessageSourceDialog } from "@/components/messages/message-source-dialog";
import { useMessageListHref } from "@/components/messages/message-detail-navigation";
import { useRowMessageIds } from "@/components/messages/open-row-context";
import { useListSelectionCount } from "@/components/messages/list-selection-context";
import { printShortcutAction } from "@/components/messages/print/print-actions";
import { useMessageMenuSlots } from "./message-menu-slots";
import { ReaderTools } from "./reader-tools";
import { AllCommandsItem, ReaderMoreMenu } from "./reader-more-menu";
import { usePaletteOpener } from "./use-palette-opener";
import { useGlassReaderMode } from "./use-glass-reader-mode";
import { confirmReportPhishing } from "@/components/messages/phishing-report";
import { confirmReportSpam } from "@/components/messages/spam-report";
import { messageShortcuts, reachableMessageShortcuts } from "./message-shortcuts";
import { useMessageReply } from "./use-message-reply";
import { useReadOnlyMail } from "./use-read-only-mail";
import { useReaderPaletteSource } from "./use-reader-palette-source";
import { useReaderActionState } from "./use-reader-action-state";
import { readerInlineActionIds } from "./reader-toolbar-overflow-utils";
import { useReaderToolbarOverflow } from "./use-reader-toolbar-overflow";
import { ToolbarSlot } from "./reader-toolbar-parts";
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
		print,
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
	const moduleSlots = useMessageMenuSlots({ messageId, mailboxId });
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
	const { glass, canReplyAll, handleReply, close, editDraft } = useGlassReaderMode({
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

	const snoozable = direction === "inbound" && status === "received";
	const moveActions = getMoveMessageActions(status, direction);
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
	const isDraft = status === "draft";
	// Priority order: what is dropped first is last. Whatever does not fit moves into "More actions".
	// The phone's bar at the bottom has room for five, so Forward stays in the menu there.
	const forwardable = glass && !isMobile && !isDraft;
	const inlineIds = readerInlineActionIds({ snoozable, draft: isDraft, forward: forwardable });
	const { rootRef, visibleIds, wordless } = useReaderToolbarOverflow(
		inlineIds,
		// `t("Reply")` stands in for a language switch, which changes every label's width.
		[isMobile, glass, inlineIds.join(), t("Reply"), shownError ?? ""].join("|"),
	);
	const overflowed = (id: string) => inlineIds.includes(id) && !visibleIds.has(id);
	const slot = (id: string, node: ReactNode) => (
		<ToolbarSlot id={id} visible={visibleIds.has(id)} wordless={wordless.has(id)}>
			{node}
		</ToolbarSlot>
	);
	const fixedSlot = (node: ReactNode, id?: string) => (
		<ToolbarSlot fixed id={id} wordless={!!id && wordless.has(id)}>
			{node}
		</ToolbarSlot>
	);
	const closeMore = () => setMoreOpen(false);
	const { triggerRef: moreTriggerRef, open: openAllCommands, onMenuCloseAutoFocus } = usePaletteOpener(closeMore);

	return (
		<div
			ref={rootRef}
			className={clsx(
				"reader-toolbar relative flex min-w-0 items-center text-neutral-600 max-md:flex-1 md:gap-1.5",
				glass ? "gap-1" : "gap-0.5 max-md:justify-end",
			)}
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

			<ReaderTools
				glass={glass}
				isMobile={isMobile}
				shortcutsEnabled={shortcutsEnabled}
				slot={slot}
				fixedSlot={fixedSlot}
				draft={isDraft}
				answerDisabled={answerDisabled}
				onReply={(mode) => void handleReply(mode)}
				forwardable={forwardable}
				canForward={canForward}
				onForward={() => void handleForward()}
				messageId={messageId}
				status={status}
				manageDisabled={manageDisabled}
				snoozable={snoozable}
				onAction={(action) => void runAction(action)}
				trash={{ forever: canDeleteForever, label: trashLabel, run: onTrashClick }}
			/>
			<Popover.Root open={moreOpen} onOpenChange={setMoreOpen}>
				{fixedSlot(
					<Tooltip label={moreOpen ? null : t("More actions")}>
						<Popover.Trigger asChild>
							<Button
								ref={moreTriggerRef}
								type="button"
								variant="ghost"
								size="roundedSM"
								data-reader-more
								aria-label={t("More actions")}
								disabled={disabled}
							>
								<MoreVertical size={16} />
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
						onCloseAutoFocus={onMenuCloseAutoFocus}
						className="ui-menu z-50 max-h-(--radix-popover-content-available-height) w-54 overflow-y-auto rounded-xl border border-neutral-200 bg-white p-2 shadow-lg has-[[data-snooze-expanded=true]]:w-72"
					>
						<ReaderMoreMenu
							overflowed={overflowed}
							messageId={messageId}
							mailboxId={mailboxId}
							status={status}
							direction={direction}
							read={read}
							disabled={disabled}
							answerDisabled={answerDisabled}
							archiveDisabled={archiveDisabled}
							manageDisabled={manageDisabled}
							canReplyAll={canReplyAll && !isDraft}
							canForward={canForward && !isDraft && !visibleIds.has("forward")}
							hasUnsubscribeUrl={!!unsubscribeUrl}
							moveActions={moveActions}
							onReply={(mode) => {
								closeMore();
								void handleReply(mode);
							}}
							onForward={() => {
								closeMore();
								void handleForward();
							}}
							onAction={(action, folderId) => void runAction(action, folderId)}
							onReportPhishing={() => void reportPhishing()}
							onUnsubscribe={() => void onUnsubscribe()}
							onBlock={() => void onBlockContact()}
							onClose={closeMore}
						/>
						<AllCommandsItem onSelect={openAllCommands} />
					</Popover.Content>
				</Popover.Portal>
			</Popover.Root>
			<MessageSourceDialog messageId={messageId} open={sourceOpen} onOpenChange={setSourceOpen} />
			{moduleSlots.overlays}
		</div>
	);
}
