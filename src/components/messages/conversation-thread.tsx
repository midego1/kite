"use client";

import { useState } from "react";
import { useGlassInbox } from "@/components/glass/use-glass-inbox";
import { useSyncedState } from "@/hooks/use-synced-state";
import { ChevronsUpDown } from "lucide-react";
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
import { ClassicConversationLine } from "./classic-conversation-line";
import { GlassConversationLine } from "./glass-conversation-line";
import { ThreadMessageActions } from "./thread-message-actions";
import { getConversationSender, partitionThread } from "./conversation-thread-utils";
import { listedAttachments } from "./inline-files-utils";
import { LinkifiedText } from "./linkified-text";
import { useReaderBody, useTranslatedReaderBody, type ReaderBodyInput } from "./use-reader-body";
import { useT } from "@/lib/i18n/use-t";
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
	remoteImagesShownIds,
	onShowRemoteImages,
	translationAvailability: availability = "hidden",
}: ConversationThreadProps) {
	const t = useT();
	const glass = useGlassInbox();
	const slice = partitionThread(messages, currentMessageId, position, latestMessagesFirst);
	if (slice.length === 0) return null;
	const firstMessage = slice[0];
	const lastMessage = slice.at(-1)!;
	const middleMessages = slice.slice(1, -1);
	const collapsed = !expandedAll && middleMessages.length > 0;
	const collapsedLabel =
		position === "before"
			? t("{count, plural, one {# older message} other {# older messages}}", { count: middleMessages.length })
			: t("{count, plural, one {# newer message} other {# newer messages}}", { count: middleMessages.length });

	return (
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
				{collapsed && glass ? (
					<li>
						<button type="button" className="glass-msg-more" onClick={() => onExpandedAllChange(true)}>
							<ChevronsUpDown aria-hidden="true" />
							{collapsedLabel}
						</button>
					</li>
				) : collapsed ? (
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
			<span data-attachment-size="" className="shrink-0 text-neutral-500">
				{formatAttachmentSize(attachment.size)}
			</span>
		</>
	);
	if (needsRiskReview(attachment))
		return (
			<button
				type="button"
				onClick={() => onReview(attachment)}
				title={t("{filename} · {label}", { filename: attachment.filename, label: t(visual.label) })}
				data-attachment-chip=""
				className={className}
			>
				{content}
			</button>
		);
	return (
		<a
			href={`/api/messages/${messageId}/attachments/${attachment.id}`}
			title={t("{filename} · {label}", { filename: attachment.filename, label: t(visual.label) })}
			data-attachment-chip=""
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
	const [locallyExpanded, setLocallyExpanded] = useState(defaultExpanded);
	const [locallyRead, setLocallyRead] = useSyncedState(message.read);
	const [starred, setStarred] = useSyncedState(message.starred);
	const glass = useGlassInbox();
	const [alwaysLoadRemoteImages] = useLoadRemoteImages();
	const readerFont = useReaderFont();
	const [reviewAttachment, setReviewAttachment] = useState<MessageAttachment | null>(null);
	const expanded = locallyExpanded;
	const sender = getConversationSender(message, currentAccountName);
	// spamSignals is only ever set on inbound mail, so a sent message in the thread derives no warning.
	// The display-name check is left out here (unlike the open message's own badge): it needs a
	// per-sender contact scan, and a thread can hold many distinct senders, so it runs only once,
	// for the message actually open in the reader, not once per row of every thread rendered.
	const senderAuthWarning = deriveSenderAuthWarning(message.spamSignals, null);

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
	const attachments = listedAttachments(message.attachments, body?.shownFiles ?? null, !!message.htmlBody);
	function onToggle() {
		const shouldExpand = !locallyExpanded;
		setLocallyExpanded(shouldExpand);
		if (!shouldExpand || locallyRead) return;
		setLocallyRead(true);
		void runSingleMessageAction(message.id, "read").catch(() => setLocallyRead(false));
	}
	const actions = (
		<ThreadMessageActions
			message={message.starred === starred ? message : { ...message, starred }}
			mailboxId={mailboxId}
			ownAddress={ownAddress}
			ownAddresses={ownAddresses}
			starOnly={!expanded}
			remoteImagesShown={remoteImagesShown}
			translate={translation.menu}
			onStarredChange={setStarred}
		/>
	);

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
				{glass ? (
					<GlassConversationLine
						message={message}
						sender={sender}
						read={locallyRead}
						starred={starred}
						expanded={expanded}
						onToggle={onToggle}
						warning={senderAuthWarning}
						attachmentCount={attachments.length}
						mailboxId={mailboxId}
						fullRecipientAddresses={showFullRecipientAddresses}
						actions={actions}
					/>
				) : (
					<ClassicConversationLine
						message={message}
						sender={sender}
						read={locallyRead}
						expanded={expanded}
						onToggle={onToggle}
						warning={senderAuthWarning}
						attachmentCount={attachments.length}
						mailboxId={mailboxId}
						fullRecipientAddresses={showFullRecipientAddresses}
						actions={actions}
					/>
				)}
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
