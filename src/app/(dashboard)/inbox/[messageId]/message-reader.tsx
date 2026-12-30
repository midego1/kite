"use client";

import { useEffect, useState } from "react";
import clsx from "clsx";
import { useKeyChanged } from "@/hooks/use-synced-state";
import { MarkAsRead } from "@/components/mark-read";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { MessageActions } from "@/components/message-actions/message-actions";
import { useReaderActionState } from "@/components/message-actions/use-reader-action-state";
import { MessageAttachmentViewer } from "@/components/message-attachment-viewer";
import { MessageAttachmentsSection } from "@/components/messages/message-attachments-section";
import { MessageDetailSkeleton } from "@/components/page-skeletons";
import { usePageLoading } from "@/components/page-loading";
import { PreviousMessage } from "@/components/previous-message";
import { ConversationThread } from "@/components/messages/conversation-thread";
import { MessageDetailNavigation } from "@/components/messages/message-detail-navigation";
import { QuickReply } from "@/components/message-actions/quick-reply";
import { useGlassInbox } from "@/components/glass/use-glass-inbox";
import { GlassReaderSkeleton } from "@/components/messages/glass-reader-skeleton";
import { GlassDraftNotice } from "@/components/messages/glass-state-notices";
import { ReaderNotices } from "@/components/messages/reader-notices";
import { SuggestionCard } from "@/components/agent/suggestion-card";
import { GlassThreadHeader } from "@/components/messages/glass-thread-header";
import { useIsMobile } from "@/components/sidebar-mobile-utils";
import { CloudFilesSection } from "./cloud-files-section";
import { ReaderBar } from "./reader-bar";
import { ReaderMessageHead } from "./reader-message-head";
import { EmailBody } from "@/components/messages/email-body";
import { RemoteImagesNotice } from "@/components/messages/email-html-frame";
import { LinkifiedText } from "@/components/messages/linkified-text";
import { ThreadMessageActions } from "@/components/messages/thread-message-actions";
import { useMessageThread } from "@/components/messages/use-message-thread";
import { useLatestMessagesFirst } from "@/components/messages/use-latest-messages-first";
import { getEmailAddress, getEmailDisplayName, splitEmailAddressList } from "@/lib/email/address";
import {
	getConversationSender,
	getThreadDateRange,
	getThreadParticipants,
} from "@/components/messages/conversation-thread-utils";
import { ReaderThreadHeader } from "@/components/messages/reader-thread-header";
import { MessageReplyButtons } from "@/components/message-actions/message-reply-buttons";
import { InlineComposerHost, InlineReplyComposer } from "@/components/compose/inline-reply-composer";
import { OneTimeCodeChip } from "@/components/messages/one-time-code-chip";
import { SendStateBanner } from "@/components/messages/send-state-banner";
import { useShowFullRecipientAddresses } from "@/components/messages/use-show-full-recipient-addresses";
import { useConversationView } from "@/components/messages/use-conversation-view";
import { orderForPrint } from "@/components/messages/print/print-document-utils";
import type { MessageAttachment, MessageDetailResponse } from "./types";
import { fetchMessageDetail, getCachedMessageDetailForDisplay, getMessageHeaderParties } from "./utils";
import { getClientSessionKey } from "@/lib/auth/client";
import { rememberMessageDetail, withLocalRead } from "@/lib/messages/detail-cache";
import { replaceInPlace } from "@/components/messages/reader-place";
import { fetchReaderThread, keptReaderThread } from "@/components/messages/reader-thread";
import { detailFromThread } from "@/components/messages/reader-thread-utils";
import { useOpenMessageBody } from "./use-open-message-body";
import { MessageTranslationBar } from "@/components/messages/message-translation-bar";
import { translationAvailability } from "@/components/messages/message-translation-utils";
import { useMessageTranslation } from "@/components/messages/use-message-translation";
import { ThreadSummaryCard } from "@/components/messages/thread-summary-card";
import { ConversationNotes } from "@/components/messages/conversation-notes";
import { useConversationNotes } from "@/components/messages/use-conversation-notes";
import { useThreadSummary } from "@/components/messages/use-thread-summary";
import { showsCurrentSummary } from "@/components/messages/thread-summary-utils";
import { useT } from "@/lib/i18n/use-t";
import { deriveSenderAuthWarning } from "@/components/messages/sender-auth-warning-utils";

/** The cached message when it can be shown before its request answers: it has its body. */
function shownFromCache(messageId: string): MessageDetailResponse | null {
	const cached = getCachedMessageDetailForDisplay(messageId);
	return cached?.message && cached.body ? withLocalRead(messageId, cached) : null;
}

/**
 * The open message, its conversation and everything around them. The folder's `MessageSplitLayout` draws it for the
 * message the address names, so opening one is a client-side change of address and no server navigation.
 */
export function MessageReader({ messageId }: { messageId: string }) {
	const t = useT();
	const glass = useGlassInbox();
	const isMobile = useIsMobile();
	const { selectedMailbox, mailboxes } = useSelectedMailbox();
	// A message the list or an earlier open already holds shows at once; the request below fills in the rest.
	const [data, setData] = useState<MessageDetailResponse | null>(() => shownFromCache(messageId));
	const [loading, setLoading] = useState(() => !shownFromCache(messageId));
	// Asks again when the account changed while the request was out (its answer belongs to the account that asked).
	const [sessionRetry, setSessionRetry] = useState(0);
	const [previewAttachment, setPreviewAttachment] = useState<MessageAttachment | null>(null);
	const [threadExpanded, setThreadExpanded] = useState(false);
	// Earlier and later messages whose remote images were shown; the open message keeps its own in useOpenMessageBody.
	const [remoteImagesShownIds, setRemoteImagesShownIds] = useState<ReadonlySet<string>>(() => new Set());
	const [latestMessagesFirst] = useLatestMessagesFirst();
	const { enabled: showFullRecipientAddresses } = useShowFullRecipientAddresses();
	usePageLoading(loading);
	const thread = useMessageThread(messageId);
	const summary = useThreadSummary(messageId, "thread");
	const notes = useConversationNotes(messageId);
	const actionState = useReaderActionState(messageId);
	const hideTriageSummary = showsCurrentSummary(summary.state, summary.hidden);
	const threadTranslationState = translationAvailability(summary.state);
	const translation = useMessageTranslation({
		messageId,
		body: data?.message?.id === messageId ? { subject: data.message.subject, ...data.body } : null,
		availability: translationAvailability(summary.state, data?.message),
	});

	useEffect(() => {
		let cancelled = false;
		// An answer that arrives after an account switch belongs to the account that asked: it is neither shown nor kept.
		const sessionKey = getClientSessionKey();
		const cachedData = shownFromCache(messageId);
		const shown = !!cachedData;
		// A message fetched ahead is shown at once, and this request's answer still replaces it.
		// So does the answer over one that was read while the mail storage was away and holds only the text.
		const complete =
			shown &&
			cachedData.attachments !== undefined &&
			!cachedData.warmed &&
			cachedData.message?.htmlBodyMissing !== "unavailable";
		// What the local copy holds shows until the server answers. The server wins, but a failure is no answer.
		let answered = false;
		let fromCopy = false;
		let refused = false;
		if (!shown)
			void keptReaderThread(messageId)?.then((kept) => {
				const detail = kept && detailFromThread(messageId, kept);
				if (cancelled || answered || !detail) return;
				fromCopy = true;
				setData({ ...withLocalRead(messageId, detail), fromCopy: true });
				setLoading(false);
			});

		async function loadMessage(): Promise<MessageDetailResponse | null> {
			// One request for the message and its conversation; the conversation hook shares it.
			const { ok, data: response, ...outcome } = await fetchReaderThread(messageId);
			refused = outcome.refused;
			// The detail call answers on its own (and says why it cannot).
			if (!ok) return fetchMessageDetail(messageId);
			const built = detailFromThread(messageId, response);
			if (!built) return fetchMessageDetail(messageId);
			const detail = withLocalRead(messageId, built);
			rememberMessageDetail(messageId, detail, sessionKey);
			return detail;
		}

		void loadMessage()
			.catch(() => (shown || fromCopy ? null : fetchMessageDetail(messageId)))
			.then((nextData) => {
				if (cancelled || complete || !nextData) return;
				const failed = !!nextData.error && !refused;
				if (failed && fromCopy) return;
				answered = !failed;
				// Dropped, and asked again for the account signed in now, instead of leaving the skeleton up.
				if (getClientSessionKey() !== sessionKey) {
					if (fromCopy) setData(null);
					if (fromCopy) setLoading(true);
					return setSessionRetry((value) => value + 1);
				}
				// The body stays usable when the rest is unavailable.
				if (shown && nextData.error) return;
				const show = () => {
					setData(nextData);
					setLoading(false);
				};
				if (fromCopy) replaceInPlace(messageId, show);
				else show();
			});
		return () => {
			cancelled = true;
		};
	}, [messageId, sessionRetry]);

	if (useKeyChanged(messageId)) {
		const cachedData = shownFromCache(messageId);
		setData(cachedData);
		setLoading(!cachedData);
		setThreadExpanded(false);
		setRemoteImagesShownIds(new Set());
	}
	const showThreadRemoteImages = (id: string) => setRemoteImagesShownIds((current) => new Set(current).add(id));

	const messageMailbox = mailboxes.find((mailbox) => mailbox.id === data?.message?.mailboxId) ?? selectedMailbox;
	// Prepared before the early returns so the body is memoized, not sanitized again on every render.
	const {
		body: readerBody,
		shownBody,
		shownText,
		ownAddress,
		ownAddresses,
		cloudAttachmentResult,
		oneTimeCode,
		blockRemoteImages,
		alwaysLoadRemoteImages,
		showRemoteImages,
	} = useOpenMessageBody(data, messageMailbox, translation.shown);
	const [conversationView] = useConversationView();

	if (loading) {
		return glass ? <GlassReaderSkeleton /> : <MessageDetailSkeleton />;
	}

	if (!data?.message || !readerBody || !shownBody) {
		return <p className="px-6 py-4 text-sm text-neutral-500">{data?.error ?? t("Message not found")}</p>;
	}

	const { message, body, attachments = [] } = data;
	const currentThreadMessage = {
		...message,
		textBody: body?.textBody ?? null,
		htmlBody: body?.htmlBody ?? null,
		attachments,
	};
	const currentAccountName = messageMailbox?.displayName ?? messageMailbox?.localPart;
	const { fromName, fromAddress } = getMessageHeaderParties(message, currentAccountName);
	// spamSignals and spoofedContact are only ever set on inbound mail, so a sent or draft message derives no warning.
	const senderAuthWarning = deriveSenderAuthWarning(message.spamSignals, message.spoofedContact);
	const toEntries = splitEmailAddressList(message.toAddr);
	// The thread may or may not list the open message itself.
	const threadSize = new Set([message.id, ...thread.messages.map((threadMessage) => threadMessage.id)]).size;
	const bodyDisplay = shownBody.display;
	const printSource = { ...currentThreadMessage, blockRemoteImages };
	// In conversation view the toolbar prints the whole conversation; each message's own menu prints just that one.
	const printConversation = conversationView && threadSize > 1;
	const print = {
		conversation: printConversation,
		getSources: () =>
			printConversation
				? orderForPrint([
						...thread.messages.map((threadMessage) => ({
							...threadMessage,
							blockRemoteImages: !alwaysLoadRemoteImages && !remoteImagesShownIds.has(threadMessage.id),
						})),
						printSource,
					])
				: [printSource],
	};
	// The glass reader on a phone: the actions are a bar at the foot of the reader instead of in its toolbar.
	const actionsBelow = glass && isMobile;
	const actions = (
		<MessageActions
			messageId={message.id}
			mailboxId={message.mailboxId}
			senderAddress={message.fromAddr}
			direction={message.direction}
			status={message.status}
			read={message.read}
			unsubscribeUrl={data.unsubscribeUrl}
			mailingList={data.mailingList}
			subject={message.subject}
			bodyText={body?.textBody}
			ownAddress={ownAddress}
			ownAddresses={ownAddresses}
			message={message}
			messageMeta={message}
			bodyHtml={body?.htmlBody}
			onSummarizeMessage={summary.summarizeMessage}
			translate={translation.menu}
			print={print}
			actionState={glass ? actionState : undefined}
		/>
	);
	const messageMenu = (
		<ThreadMessageActions
			message={currentThreadMessage}
			mailboxId={message.mailboxId}
			ownAddress={ownAddress}
			ownAddresses={ownAddresses}
			starOnly={
				!thread.messages.some((threadMessage) => threadMessage.id === message.id) ||
				!thread.messages.some((threadMessage) => threadMessage.id !== message.id)
			}
			remoteImagesShown={!blockRemoteImages}
			translate={translation.menu}
		/>
	);
	const subject = translation.shown?.subject ?? message.subject ?? "(no subject)";
	return (
		<InlineComposerHost messageId={message.id}>
			<ReaderBar
				glass={glass}
				actionsBelow={actionsBelow}
				navigation={
					<MessageDetailNavigation messageId={message.id} unread={message.direction === "inbound" && !message.read} />
				}
				actions={actions}
			/>

			<div
				data-reader-scroll
				className="h-full overflow-y-auto overscroll-contain scrollbar-gutter-stable flex-1 min-h-0"
			>
				{/* Only the server's answer opens a message: a copy may be of one moved to Spam or marked unread elsewhere. */}
				{!message.read && !data.fromCopy && <MarkAsRead messageId={message.id} />}

				{/* The reading column: header, notice and body share its one width. */}
				<div className={glass ? "glass-thread" : "mx-auto w-full max-w-3xl"}>
					{glass ? (
						<GlassThreadHeader subject={subject} count={threadSize} mailboxId={message.mailboxId} />
					) : (
						<ReaderThreadHeader
							subject={subject}
							count={threadSize}
							range={getThreadDateRange([
								message.createdAt,
								...thread.messages.map((threadMessage) => threadMessage.createdAt),
							])}
							participants={getThreadParticipants([
								{ name: fromName, address: fromAddress },
								...thread.messages.map((threadMessage) => ({
									name: getConversationSender(threadMessage, currentAccountName),
									address: getEmailAddress(threadMessage.fromAddr),
								})),
								...toEntries.map((entry) => ({ name: getEmailDisplayName(entry), address: getEmailAddress(entry) })),
							])}
							mailboxId={message.mailboxId}
							ownAddress={ownAddress}
							ownAddresses={ownAddresses}
						/>
					)}
					<ConversationThread
						currentMessageId={message.id}
						position={latestMessagesFirst ? "after" : "before"}
						messages={thread.messages}
						mailboxId={message.mailboxId}
						currentAccountName={currentAccountName}
						ownAddress={ownAddress}
						ownAddresses={ownAddresses}
						latestMessagesFirst={latestMessagesFirst}
						showFullRecipientAddresses={showFullRecipientAddresses}
						expandedAll={threadExpanded}
						onExpandedAllChange={setThreadExpanded}
						remoteImagesShownIds={remoteImagesShownIds}
						onShowRemoteImages={showThreadRemoteImages}
						translationAvailability={threadTranslationState}
					/>
					{/* Every message of the conversation is a section under a hairline, as in Zero's reader. */}
					<article data-message-id={message.id} className="border-t border-neutral-200 px-4 py-4 sm:px-7">
						<div className="w-full">
							<ReaderMessageHead
								glass={glass}
								message={message}
								via={message.via ?? thread.messages.find((entry) => entry.id === message.id)?.via}
								fromName={fromName}
								fromAddress={fromAddress}
								toEntries={toEntries}
								ownAddress={ownAddress}
								ownAddresses={ownAddresses}
								fullRecipientAddresses={showFullRecipientAddresses}
								unverified={senderAuthWarning !== null}
								menu={messageMenu}
							/>
							<ReaderNotices
								key={message.id}
								message={message}
								mailbox={messageMailbox}
								mailingList={data.mailingList}
								unsubscribeUrl={data.unsubscribeUrl}
								senderWarning={senderAuthWarning}
							/>
							<SendStateBanner message={message} />
							<GlassDraftNotice message={message} />
							<OneTimeCodeChip code={oneTimeCode} />
							{/* What Kite and the team say about the conversation. It has this one place whatever the order of the
							    conversation, so it never moves or loads again when the other messages arrive. */}
							<div className={clsx("reader-overview", !glass && "-mx-4 sm:-mx-7")}>
								<ThreadSummaryCard key={message.id} controller={summary} />
								<ConversationNotes
									controller={notes}
									emails={[
										...thread.messages.map((threadMessage) => ({
											id: threadMessage.id,
											sender: getConversationSender(threadMessage, currentAccountName),
											createdAt: threadMessage.createdAt,
										})),
										{ id: message.id, sender: fromName, createdAt: message.createdAt },
									]}
								/>
								<SuggestionCard
									mailboxId={message.mailboxId}
									messageId={message.id}
									threadId={message.threadId}
									hideSummary={hideTriageSummary}
								/>
							</div>
							<div className="prose mt-1 max-w-none text-neutral-900">
								<MessageTranslationBar controller={translation} />
								{shownBody.blockedRemoteImages > 0 && <RemoteImagesNotice onShow={showRemoteImages} />}
								<EmailBody
									key={message.id}
									html={shownBody.html}
									colours={shownBody.colours}
									quotedHtml={shownBody.quotedHtml}
									quotedColours={shownBody.quotedColours}
									className="email-body mx-auto"
									fallback={
										<pre dir="auto" className="reading-text whitespace-pre-wrap text-sm text mx-auto">
											<LinkifiedText text={shownText} />
										</pre>
									}
								/>
								{bodyDisplay.quotedContent.map((quotedContent) => (
									<PreviousMessage
										key={`${quotedContent.dateLine}-${quotedContent.content.slice(0, 24)}`}
										message={quotedContent}
									/>
								))}
							</div>
							<CloudFilesSection attachments={cloudAttachmentResult.attachments} />
							<MessageAttachmentsSection
								attachments={attachments}
								messageId={message.id}
								mailboxId={message.mailboxId ?? null}
								onPreview={setPreviewAttachment}
							/>
							<MessageReplyButtons
								mailboxId={message.mailboxId}
								senderAddress={message.fromAddr}
								direction={message.direction}
								subject={message.subject}
								bodyText={body?.textBody}
								bodyHtml={body?.htmlBody}
								ownAddress={ownAddress}
								ownAddresses={ownAddresses}
								message={message}
								messageMeta={message}
							/>
						</div>
					</article>
					<ConversationThread
						currentMessageId={message.id}
						position={latestMessagesFirst ? "before" : "after"}
						messages={thread.messages}
						mailboxId={message.mailboxId}
						currentAccountName={currentAccountName}
						ownAddress={ownAddress}
						ownAddresses={ownAddresses}
						latestMessagesFirst={latestMessagesFirst}
						showFullRecipientAddresses={showFullRecipientAddresses}
						expandedAll={threadExpanded}
						onExpandedAllChange={setThreadExpanded}
						remoteImagesShownIds={remoteImagesShownIds}
						onShowRemoteImages={showThreadRemoteImages}
						translationAvailability={threadTranslationState}
					/>
				</div>
				<MessageAttachmentViewer
					attachment={previewAttachment}
					messageId={message.id}
					open={previewAttachment !== null}
					onOpenChange={(open) => {
						if (!open) setPreviewAttachment(null);
					}}
				/>
			</div>
			<InlineReplyComposer
				messageId={message.id}
				collapsed={
					<QuickReply
						name={fromName}
						message={message}
						body={body}
						ownAddress={ownAddress}
						ownAddresses={ownAddresses}
					/>
				}
			/>
			{actionsBelow && <div className="glass-reader-bottom">{actions}</div>}
		</InlineComposerHost>
	);
}
