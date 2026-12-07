"use client";

import { useState } from "react";
import { useSyncedState } from "@/hooks/use-synced-state";
import { formatUserDate } from "@/lib/time/utils";
import { ChevronsUpDown, Paperclip } from "lucide-react";
import { ContactAvatar } from "@/components/contacts/contact-avatar";
import { EmailBody } from "@/components/messages/email-body";
import { RemoteImagesNotice } from "@/components/messages/email-html-frame";
import { useLoadRemoteImages } from "@/components/messages/use-load-remote-images";
import { useReaderFont } from "@/components/messages/use-reader-font";
import { runSingleMessageAction } from "@/components/message-actions/utils";
import { formatAttachmentSize } from "@/app/(dashboard)/inbox/[messageId]/utils";
import { getAttachmentVisual } from "@/components/message-attachment-card-utils";
import { MessageAttachmentViewer } from "@/components/message-attachment-viewer";
import type { MessageAttachment } from "@/app/(dashboard)/inbox/[messageId]/types";
import { needsRiskReview } from "@/lib/email/attachment-risk";

import { cn } from "@/lib/utils";
import type { ThreadMessage } from "@/hooks/types";
import type { ConversationMessageCardProps, ConversationThreadProps } from "./conversation-thread-types";
import type { TranslationAvailability } from "./message-translation-types";
import { ViaAccountChip } from "./via-account-chip";
import { ThreadMessageActions } from "./thread-message-actions";
import {
	getConversationRecipients,
	getConversationSender,
	getConversationSenderEmail,
	partitionThread,
} from "./conversation-thread-utils";
import clsx from "clsx";
import { LinkifiedText } from "./linkified-text";
import { useReaderBody, useTranslatedReaderBody, type ReaderBodyInput } from "./use-reader-body";
import { SuggestionCard } from "../agent/suggestion-card";
import { useT } from "@/lib/i18n/use-t";
import { SenderAuthBadge } from "./sender-auth-badge";
import { deriveSenderAuthWarning } from "./sender-auth-warning-utils";
import { MessageTranslationBar } from "./message-translation-bar";
import { useMessageTranslation } from "./use-message-translation";
import { isSummaryEligible } from "@/lib/agent/summaries/summary-utils";

/**
 * The other messages in a conversation, ordered oldest to newest and collapsed
 * until opened. Readers can also expand the full visible portion at once.
 */
export function ConversationThread({
	currentMessageId,
	position,
	messages,
	mailboxId,
	currentAccountName,
	ownAddress,
	ownAddresses,
	latestMessagesFirst,
	expandedAll,
	onExpandedAllChange,
	showFullRecipientAddresses = false,
	threadId = null,
	hideTriageSummary = false,
	remoteImagesShownIds,
	onShowRemoteImages,
	translationAvailability: availability = "hidden",
}: ConversationThreadProps) {
	const t = useT();
	const slice = partitionThread(messages, currentMessageId, position, latestMessagesFirst);
	// The reader mounts one thread above the message and one below; only the upper one carries the card.
	const card =
		position === (latestMessagesFirst ? "after" : "before") ? (
			<SuggestionCard
				mailboxId={mailboxId}
				messageId={currentMessageId}
				threadId={threadId}
				hideSummary={hideTriageSummary}
			/>
		) : null;
	if (slice.length === 0) return card;
	const firstMessage = slice[0];
	const lastMessage = slice.at(-1)!;
	const middleMessages = slice.slice(1, -1);
	const collapsed = !expandedAll && middleMessages.length > 0;
	const collapsedLabel =
		position === "before"
			? t("{count, plural, one {# older message} other {# older messages}}", { count: middleMessages.length })
			: t("{count, plural, one {# newer message} other {# newer messages}}", { count: middleMessages.length });

	return (
		<>
			{card}
			<section
				aria-label={
					position === "before" ? t("Earlier messages in this conversation") : t("Later messages in this conversation")
				}
				className={cn(position === (latestMessagesFirst ? "before" : "after") ? "pb-6" : "")}
			>
				<ol>
					<li className={"border-t-0"}>
						<ConversationMessageCard
							message={firstMessage}
							mailboxId={mailboxId}
							currentAccountName={currentAccountName}
							ownAddress={ownAddress}
							ownAddresses={ownAddresses}
							showFullRecipientAddresses={showFullRecipientAddresses}
							remoteImagesShown={remoteImagesShownIds.has(firstMessage.id)}
							onShowRemoteImages={() => onShowRemoteImages(firstMessage.id)}
							translationAvailability={availability}
						/>
					</li>
					{collapsed ? (
						<li className="flex items-center justify-center gap-1 border-t border-neutral-200 py-3 text-center">
							<span className="flex flex-row items-center gap-2 px-6">
								<span className="text-sm font-medium text-neutral-600">{collapsedLabel}</span>
								<button
									type="button"
									onClick={() => onExpandedAllChange(true)}
									aria-label={t("Expand {collapsedLabel}", { collapsedLabel })}
									title={t("Expand {collapsedLabel}", { collapsedLabel })}
									className="inline-flex h-6 w-6 items-center justify-center rounded-full text-neutral-500 hover:bg-neutral-100 hover:text-neutral-900"
								>
									<ChevronsUpDown className="h-4 w-4" />
								</button>
							</span>
						</li>
					) : (
						middleMessages.map((message) => (
							<li key={message.id}>
								<ConversationMessageCard
									message={message}
									mailboxId={mailboxId}
									currentAccountName={currentAccountName}
									ownAddress={ownAddress}
									ownAddresses={ownAddresses}
									showFullRecipientAddresses={showFullRecipientAddresses}
									remoteImagesShown={remoteImagesShownIds.has(message.id)}
									onShowRemoteImages={() => onShowRemoteImages(message.id)}
									translationAvailability={availability}
								/>
							</li>
						))
					)}
					{lastMessage.id !== firstMessage.id && (
						<li>
							<ConversationMessageCard
								message={lastMessage}
								mailboxId={mailboxId}
								currentAccountName={currentAccountName}
								ownAddress={ownAddress}
								ownAddresses={ownAddresses}
								showFullRecipientAddresses={showFullRecipientAddresses}
								remoteImagesShown={remoteImagesShownIds.has(lastMessage.id)}
								onShowRemoteImages={() => onShowRemoteImages(lastMessage.id)}
								translationAvailability={availability}
							/>
						</li>
					)}
				</ol>
			</section>
		</>
	);
}

/**
 * An earlier message's attachment as the same chip as the open message's: its type, name and size. A file that
 * needs the risk warning opens the viewer instead of downloading.
 */
function ThreadAttachmentChip({
	messageId,
	attachment,
	onReview,
}: {
	messageId: string;
	attachment: MessageAttachment;
	onReview: (attachment: MessageAttachment) => void;
}) {
	const t = useT();
	const visual = getAttachmentVisual(attachment);
	const Icon = visual.icon;
	const iconColor = visual.iconClassName
		.split(" ")
		.filter((name) => name.startsWith("text-"))
		.join(" ");
	const className =
		"flex h-9 max-w-full items-center gap-2 rounded-lg bg-neutral-100 px-2.5 text-sm transition-colors hover:bg-neutral-200";
	const content = (
		<>
			<Icon className={cn("h-4 w-4 shrink-0", iconColor)} aria-hidden="true" />
			<span className="min-w-0 max-w-48 truncate text-neutral-900">{attachment.filename}</span>
			<span className="shrink-0 text-neutral-500">{formatAttachmentSize(attachment.size)}</span>
		</>
	);
	if (needsRiskReview(attachment))
		return (
			<button
				type="button"
				onClick={() => onReview(attachment)}
				title={t("{filename} · {label}", { filename: attachment.filename, label: t(visual.label) })}
				className={className}
			>
				{content}
			</button>
		);
	return (
		<a
			href={`/api/messages/${messageId}/attachments/${attachment.id}`}
			title={t("{filename} · {label}", { filename: attachment.filename, label: t(visual.label) })}
			className={className}
		>
			{content}
		</a>
	);
}

/** A card's body, in the original or its translation, with the translation's controls. */
function useCardBody(message: ThreadMessage, input: ReaderBodyInput | null, availability: TranslationAvailability) {
	const original = useReaderBody(input);
	const translation = useMessageTranslation({
		messageId: message.id,
		body: input && { subject: message.subject, textBody: message.textBody, htmlBody: message.htmlBody },
		availability: availability === "ready" && !isSummaryEligible(message) ? "hidden" : availability,
	});
	const translated = useTranslatedReaderBody(input, translation.shown);
	return { body: translated ?? original, translation };
}

export function ConversationMessageCard({
	message,
	mailboxId,
	currentAccountName,
	ownAddress,
	ownAddresses,
	defaultExpanded = false,
	showFullRecipientAddresses = false,
	remoteImagesShown,
	onShowRemoteImages,
	translationAvailability: availability = "hidden",
}: ConversationMessageCardProps) {
	const t = useT();
	const [locallyExpanded, setLocallyExpanded] = useState(defaultExpanded);
	const [locallyRead, setLocallyRead] = useSyncedState(message.read);
	const [alwaysLoadRemoteImages] = useLoadRemoteImages();
	const readerFont = useReaderFont();
	const [reviewAttachment, setReviewAttachment] = useState<MessageAttachment | null>(null);
	const expanded = locallyExpanded;
	const sender = getConversationSender(message, currentAccountName);
	const senderEmail = getConversationSenderEmail(message);
	// spamSignals is only ever set on inbound mail, so a sent message in the thread derives no warning.
	// The display-name check is left out here (unlike the open message's own badge): it needs a
	// per-sender contact scan, and a thread can hold many distinct senders, so it runs only once,
	// for the message actually open in the reader, not once per row of every thread rendered.
	const senderAuthWarning = deriveSenderAuthWarning(message.spamSignals, null);
	const recipients = getConversationRecipients(message, showFullRecipientAddresses ? "full" : "address");
	// const href = `${getMessageBackHref(message.direction, message.status)}/${message.id}`;
	const outbound = message.direction === "outbound";
	const attachments = message.attachments.filter((attachment) => attachment.disposition === "attachment");

	// Collapsed cards render no body, so they never sanitize; an open one sanitizes once per message and setting.
	const input = expanded
		? {
				messageId: message.id,
				textBody: message.textBody,
				htmlBody: message.htmlBody,
				snippet: message.snippet,
				attachments: message.attachments,
				blockRemoteImages: !alwaysLoadRemoteImages && !remoteImagesShown,
				dropFontFamily: readerFont !== undefined,
			}
		: null;
	const { body, translation } = useCardBody(message, input, availability);

	return (
		<article
			data-message-id={message.id}
			data-expanded={expanded}
			data-unread={!locallyRead}
			className={cn(
				"glass-msg",
				// Each message is a section under a hairline, like the open one, as in Zero's reader.
				"border-t border-neutral-200 bg-white px-4 transition-colors sm:px-7",
				!expanded && "hover:bg-neutral-50",
			)}
		>
			<div className="w-full">
				<div className="glass-msg-line flex w-full flex-wrap items-start gap-x-3 py-4">
					<button
						type="button"
						onClick={() => {
							const shouldExpand = !locallyExpanded;
							setLocallyExpanded(shouldExpand);
							if (!shouldExpand || locallyRead) return;
							setLocallyRead(true);
							void runSingleMessageAction(message.id, "read").catch(() => setLocallyRead(false));
						}}
						aria-expanded={expanded}
						className="glass-msg-toggle flex min-w-0 flex-1 basis-40 items-center gap-3 text-start cursor-pointer"
					>
						<ContactAvatar
							mailboxId={mailboxId}
							address={message.fromAddr}
							name={sender}
							hasManagedAvatar={message.fromContactHasAvatar}
							managedAvatarUrl={outbound && mailboxId ? `/api/mailboxes/${mailboxId}/avatar` : undefined}
							className={cn("glass-msg-avatar", expanded && "mt-1")}
						/>
						<span className="glass-msg-text min-w-0 flex-1">
							<div className="glass-msg-who flex flex-col">
								<span
									className={cn(
										"glass-msg-from reading-font truncate text-sm font-semibold mt-1",
										locallyRead || outbound ? "text-neutral-900" : "font-semibold text-neutral-900",
									)}
								>
									<span dir="auto">{sender}</span>
									<SenderAuthBadge warning={senderAuthWarning} className="ms-1" interactive={false} />
									{expanded && <span className="text-xs ms-1 opacity-50 font-normal">&lt;{senderEmail}&gt;</span>}
								</span>
								{expanded && recipients && (
									<span className="text-xs font-normal text-neutral-500">{t("to {recipients}", { recipients })}</span>
								)}
							</div>
							{!expanded && (
								<span
									dir="auto"
									className={clsx(
										!locallyRead ? "font-semibold" : "text-neutral-500",
										"glass-msg-snip reading-font block truncate text-start text-[13px]",
									)}
								>
									{message.snippet || t("No preview")}
								</span>
							)}
						</span>
					</button>
					<span
						className={clsx(
							!locallyRead ? "font-semibold" : "",
							"glass-msg-when flex shrink-0 items-center gap-2 text-xs me-2 mt-2",
						)}
					>
						<ViaAccountChip message={message} filter className="font-medium" />
						{attachments.length > 0 && (
							<Paperclip
								className="h-3.5 w-3.5"
								aria-label={t("{count, plural, one {# attachment} other {# attachments}}", {
									count: attachments.length,
								})}
							/>
						)}
						{formatUserDate(message.createdAt, {
							month: "short",
							day: "2-digit",
							year: "numeric",
							hour: "2-digit",
							minute: "2-digit",
						})}
					</span>
					<ThreadMessageActions
						message={message}
						mailboxId={mailboxId}
						ownAddress={ownAddress}
						ownAddresses={ownAddresses}
						starOnly={!expanded}
						remoteImagesShown={remoteImagesShown}
						translate={translation.menu}
					/>
				</div>
				{expanded && body && (
					<div className="pb-6 pt-1">
						<MessageTranslationBar controller={translation} />
						{body.blockedRemoteImages > 0 && <RemoteImagesNotice onShow={onShowRemoteImages} />}
						<EmailBody
							html={body.html}
							colours={body.colours}
							quotedHtml={body.quotedHtml}
							quotedColours={body.quotedColours}
							className="email-body max-w-none"
							fallback={
								<pre dir="auto" className="reading-text whitespace-pre-wrap font-sans text-sm text-neutral-900">
									<LinkifiedText text={body.display.latestContent} />
								</pre>
							}
						/>
						{attachments.length > 0 && (
							<ul className="mt-4 flex flex-wrap gap-2">
								{attachments.map((attachment) => (
									<li key={attachment.id}>
										<ThreadAttachmentChip
											messageId={message.id}
											attachment={attachment}
											onReview={setReviewAttachment}
										/>
									</li>
								))}
							</ul>
						)}
					</div>
				)}
			</div>
			<MessageAttachmentViewer
				attachment={reviewAttachment}
				messageId={message.id}
				open={reviewAttachment !== null}
				onOpenChange={(open) => {
					if (!open) setReviewAttachment(null);
				}}
			/>
		</article>
	);
}
