"use client";

import { createElement, useRef, useState } from "react";
import { useSyncedState } from "@/hooks/use-synced-state";
import { Ban, FileCode2, Forward, Mail, MailOpen, MoreVertical, Reply, ReplyAll, Star } from "lucide-react";
import { useCompose } from "@/components/compose/compose-context";
import { openReplyWhenMade } from "@/components/compose/late-reply";
import { useGlassInbox } from "@/components/glass/use-glass-inbox";
import { MessageSourceDialog } from "@/components/messages/message-source-dialog";
import { usePaletteSource } from "@/components/shortcuts/palette-registry";
import { useIsMobile } from "@/components/sidebar-mobile-utils";
import { useDismissible } from "@/components/use-dismissible";
import { getOwnAddressForMessage } from "@/app/(dashboard)/inbox/[messageId]/utils";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import {
	blockMessageContact,
	createForwardDraft,
	createReplyDraft,
	getMoveMessageActions,
	getReplyRecipients,
	getReplyThreading,
	hasAdditionalRecipients,
	runSingleMessageAction,
} from "@/components/message-actions/utils";
import { toggleMessageStar } from "./message-list-row-actions-utils";
import { MessageTranslateItem } from "./message-translate-item";
import { PrintMenuItems } from "./print/print-menu-items";
import { useLoadRemoteImages } from "./use-load-remote-images";
import { useMessageAccess } from "./use-message-access";
import { confirmReportSpam } from "./spam-report";
import type { ThreadMessageActionsProps } from "./thread-message-actions-types";
import type { ReplyMode } from "@/components/message-actions/types";
import { useT } from "@/lib/i18n/use-t";

const MENU_ITEM_CLASS =
	"flex w-full items-center gap-2 rounded-lg px-3 py-2 text-start text-sm hover:bg-neutral-100 pointer-coarse:py-3 disabled:cursor-not-allowed disabled:text-neutral-400 disabled:hover:bg-transparent";

/** The star as a button beside the message's time. */
function StarButton({ starred, disabled, onToggle }: { starred: boolean; disabled: boolean; onToggle: () => void }) {
	const t = useT();
	const label = starred ? t("Remove star") : t("Star");
	return (
		<Tooltip label={label}>
			<Button
				type="button"
				variant="ghost"
				size="sm"
				className="h-8 w-8 px-0 pointer-coarse:h-11 pointer-coarse:w-11"
				aria-label={label}
				aria-pressed={starred}
				disabled={disabled}
				onClick={onToggle}
			>
				<Star className={starred ? "h-4 w-4 fill-amber-400 text-amber-400" : "h-4 w-4"} />
			</Button>
		</Tooltip>
	);
}

/** On a phone the glass reader has an unset star in the message's menu; the folded line has no menu. */
function useStarInMenu(starred: boolean, starOnly: boolean): boolean {
	const glass = useGlassInbox();
	const isMobile = useIsMobile();
	return glass && isMobile && !starOnly && !starred;
}

/** The classic reader's Reply beside each message. The glass reader has the one Reply in its toolbar. */
function ReplyButton({ disabled, onReply }: { disabled: boolean; onReply: () => void }) {
	const t = useT();
	if (useGlassInbox()) return null;
	return (
		<Tooltip label={t("Reply")}>
			<Button
				type="button"
				variant="ghost"
				size="sm"
				className="h-8 w-8 px-0 pointer-coarse:h-11 pointer-coarse:w-11"
				aria-label={t("Reply")}
				disabled={disabled}
				onClick={onReply}
			>
				<Reply className="h-4 w-4 rtl:-scale-x-100" />
			</Button>
		</Tooltip>
	);
}

/**
 * One message's own star and menu. The glass reader leaves the Reply button out, since its toolbar has the one Reply
 * (the menu still answers this message in particular), and on a phone an unset star is in the menu.
 */
export function ThreadMessageActions({
	message,
	mailboxId,
	ownAddress,
	ownAddresses = [],
	starOnly = false,
	remoteImagesShown = false,
	translate,
	onStarredChange,
}: ThreadMessageActionsProps) {
	const t = useT();
	const { openDraftComposer } = useCompose();
	const [alwaysLoadRemoteImages] = useLoadRemoteImages();
	const [starred, setStarred] = useSyncedState(message.starred);
	const [moreOpen, setMoreOpen] = useState(false);
	const moreRef = useRef<HTMLDivElement>(null);
	useDismissible(moreOpen, () => setMoreOpen(false), moreRef);
	const [sourceOpen, setSourceOpen] = useState(false);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const canReplyAll = hasAdditionalRecipients(message, ownAddresses);
	const moveActions = getMoveMessageActions(message.status, message.direction);
	const replyFromAddress = ownAddresses.length > 0 ? getOwnAddressForMessage(message, ownAddresses) : ownAddress;
	// As in the reader: mail the user may only read is never answered, moved or deleted (the server refuses it too).
	const access = useMessageAccess();
	const cannotAnswer = !access.canSend(mailboxId);
	const cannotManage = access.cannotManage(mailboxId);

	const starInMenu = useStarInMenu(starred, starOnly);

	if (starOnly && moreOpen) setMoreOpen(false);

	async function onToggleStar() {
		setPending(true);
		setError(null);
		try {
			const next = (await toggleMessageStar(message.id)).starred;
			setStarred(next);
			onStarredChange?.(next);
		} catch (nextError) {
			setError(nextError instanceof Error ? nextError.message : t("Unable to update star"));
		} finally {
			setPending(false);
		}
	}

	async function onReply(mode: ReplyMode) {
		setMoreOpen(false);
		setPending(true);
		setError(null);
		try {
			const create = () =>
				createReplyDraft({
					original: message,
					mailboxId,
					senderAddress: message.fromAddr,
					ownAddress: replyFromAddress,
					subject: message.subject,
					bodyText: message.textBody,
					bodyHtml: message.htmlBody,
					sentAt: message.createdAt,
					recipients: getReplyRecipients(message, ownAddresses, mode),
					threading: getReplyThreading(message),
				});
			await openReplyWhenMade(create, (draftId, late) => openDraftComposer(draftId, undefined, late));
		} catch (nextError) {
			setError(nextError instanceof Error ? nextError.message : t("Could not start reply"));
		} finally {
			setPending(false);
		}
	}

	async function onForward() {
		setMoreOpen(false);
		setPending(true);
		setError(null);
		try {
			const create = () =>
				createForwardDraft({
					mailboxId,
					ownAddress: replyFromAddress,
					message,
					bodyText: message.textBody,
					bodyHtml: message.htmlBody,
				});
			await openReplyWhenMade(create, (draftId, late) => openDraftComposer(draftId, undefined, late));
		} catch (nextError) {
			setError(nextError instanceof Error ? nextError.message : t("Could not start forward"));
		} finally {
			setPending(false);
		}
	}

	async function onMessageAction(action: Parameters<typeof runSingleMessageAction>[1]) {
		setMoreOpen(false);
		if (action === "spam" && !(await confirmReportSpam(1))) return;
		setPending(true);
		setError(null);
		try {
			await runSingleMessageAction(message.id, action);
		} catch (nextError) {
			setError(nextError instanceof Error ? nextError.message : t("Could not update message"));
		} finally {
			setPending(false);
		}
	}

	async function onBlock() {
		if (!mailboxId) return;
		setMoreOpen(false);
		setPending(true);
		setError(null);
		try {
			await blockMessageContact({ mailboxId, senderAddress: message.fromAddr });
			await runSingleMessageAction(message.id, "trash");
		} catch (nextError) {
			setError(nextError instanceof Error ? nextError.message : t("Could not block contact"));
		} finally {
			setPending(false);
		}
	}

	usePaletteSource(
		"star",
		{ messageId: message.id, starred, toggle: () => void onToggleStar() },
		`${message.id}|${starred}`,
	);

	return (
		<div className="flex items-center gap-0.5">
			{error && (
				<span role="alert" className="me-1 max-w-32 truncate text-xs text-red-600" title={error}>
					{error}
				</span>
			)}
			{!starInMenu && <StarButton starred={starred} disabled={pending} onToggle={() => void onToggleStar()} />}
			{!starOnly && (
				<>
					<ReplyButton disabled={pending || cannotAnswer} onReply={() => void onReply("reply")} />
					<div ref={moreRef} className="relative">
						<Tooltip label={t("More actions")}>
							<Button
								type="button"
								variant="ghost"
								size="sm"
								className="h-8 w-8 px-0 pointer-coarse:h-11 pointer-coarse:w-11"
								aria-label={t("More actions")}
								aria-haspopup="menu"
								aria-expanded={moreOpen}
								disabled={pending}
								onClick={() => setMoreOpen((open) => !open)}
							>
								<MoreVertical className="h-4 w-4" />
							</Button>
						</Tooltip>
						{moreOpen && (
							<div className="ui-menu absolute end-0 z-30 mt-1 max-h-[min(70vh,24rem)] w-56 overflow-y-auto rounded-xl border border-neutral-200 bg-white p-2 text-neutral-700 shadow-lg">
								{starInMenu && (
									<button
										type="button"
										className={MENU_ITEM_CLASS}
										onClick={() => {
											setMoreOpen(false);
											void onToggleStar();
										}}
									>
										<Star className="h-4 w-4" /> {t("Star")}
									</button>
								)}
								<button
									type="button"
									className={MENU_ITEM_CLASS}
									disabled={cannotAnswer}
									onClick={() => void onReply("reply")}
								>
									<Reply className="h-4 w-4 rtl:-scale-x-100" /> {t("Reply")}
								</button>
								{canReplyAll && (
									<button
										type="button"
										className={MENU_ITEM_CLASS}
										disabled={cannotAnswer}
										onClick={() => void onReply("replyAll")}
									>
										<ReplyAll className="h-4 w-4 rtl:-scale-x-100" /> {t("Reply all")}
									</button>
								)}
								<button
									type="button"
									className={MENU_ITEM_CLASS}
									disabled={cannotAnswer}
									onClick={() => void onForward()}
								>
									<Forward className="h-4 w-4 rtl:-scale-x-100" /> {t("Forward")}
								</button>
								<button
									type="button"
									className={MENU_ITEM_CLASS}
									onClick={() => {
										setMoreOpen(false);
										setSourceOpen(true);
									}}
								>
									<FileCode2 className="h-4 w-4" /> {t("Show original")}
								</button>
								{translate && <MessageTranslateItem menu={translate} onClose={() => setMoreOpen(false)} />}
								<PrintMenuItems
									print={{
										conversation: false,
										getSources: () => [
											{ ...message, blockRemoteImages: !alwaysLoadRemoteImages && !remoteImagesShown },
										],
									}}
									onSelect={() => setMoreOpen(false)}
								/>
								<hr className="my-1 border-neutral-100" />
								<button
									type="button"
									className={MENU_ITEM_CLASS}
									onClick={() => void onMessageAction(message.read ? "unread" : "read")}
								>
									{message.read ? <Mail className="h-4 w-4" /> : <MailOpen className="h-4 w-4" />}
									{message.read ? t("Mark as unread") : t("Mark as read")}
								</button>
								{moveActions.map((item) => (
									<button
										key={item.action}
										type="button"
										className={MENU_ITEM_CLASS}
										disabled={cannotManage}
										onClick={() => void onMessageAction(item.action)}
									>
										{createElement(item.icon, { size: 16 })} {item.label}
									</button>
								))}
								{message.direction === "inbound" && mailboxId && (
									<>
										<hr className="my-1 border-neutral-100" />
										<button
											type="button"
											className={MENU_ITEM_CLASS}
											disabled={cannotManage}
											onClick={() => void onBlock()}
										>
											<Ban className="h-4 w-4" /> {t("Block contact")}
										</button>
									</>
								)}
							</div>
						)}
					</div>
					<MessageSourceDialog messageId={message.id} open={sourceOpen} onOpenChange={setSourceOpen} />
				</>
			)}
		</div>
	);
}
