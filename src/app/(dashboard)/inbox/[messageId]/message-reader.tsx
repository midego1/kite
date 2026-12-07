"use client";

import { useEffect, useState } from "react";
import { Cloud, ExternalLink } from "lucide-react";
import { formatUserDate } from "@/lib/time/utils";
import { useKeyChanged } from "@/hooks/use-synced-state";
import { MarkAsRead } from "@/components/mark-read";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { ContactCard } from "@/components/contacts/contact-card";
import { ContactAvatar } from "@/components/contacts/contact-avatar";
import { MessageActions } from "@/components/message-actions/message-actions";
import { READER_TOOLBAR_SPACER_ATTR } from "@/components/message-actions/use-reader-toolbar-overflow";
import { MessageAttachmentViewer } from "@/components/message-attachment-viewer";
import { MessageAttachmentsSection } from "@/components/messages/message-attachments-section";
import { MessageDetailSkeleton } from "@/components/page-skeletons";
import { usePageLoading } from "@/components/page-loading";
import { PreviousMessage } from "@/components/previous-message";
import { ConversationThread } from "@/components/messages/conversation-thread";
import { MessageDetailNavigation } from "@/components/messages/message-detail-navigation";
import { QuickReply } from "@/components/message-actions/quick-reply";
import { AssistantButton } from "@/components/agent/assistant-button";
import { MessageReadingHeaderButton } from "@/components/messages/message-reading-header-button";
import { EmailBody } from "@/components/messages/email-body";
import { RemoteImagesNotice } from "@/components/messages/email-html-frame";
import { LinkifiedText } from "@/components/messages/linkified-text";
import { ThreadMessageActions } from "@/components/messages/thread-message-actions";
import { ViaAccountChip } from "@/components/messages/via-account-chip";
import { useMessageThread } from "@/components/messages/use-message-thread";
import { useLatestMessagesFirst } from "@/components/messages/use-latest-messages-first";
import { useMessageListVisibility } from "@/components/messages/message-list-visibility";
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
import { ScreenerBanner } from "@/components/screener/screener-banner";
import { RecipientList } from "@/components/messages/recipient-list";
import { useShowFullRecipientAddresses } from "@/components/messages/use-show-full-recipient-addresses";
import { useConversationView } from "@/components/messages/use-conversation-view";
import { orderForPrint } from "@/components/messages/print/print-document-utils";
import type { MessageAttachment, MessageDetailResponse } from "./types";
import { fetchMessageDetail, getCachedMessageDetailForDisplay, getMessageHeaderParties } from "./utils";
import { getClientSessionKey } from "@/lib/auth/client";
import { rememberMessageDetail, withLocalRead } from "@/lib/messages/detail-cache";
import { fetchReaderThread } from "@/components/messages/reader-thread";
import { detailFromThread } from "@/components/messages/reader-thread-utils";
import { useOpenMessageBody } from "./use-open-message-body";
import { useAssistantOpen } from "@/components/agent/assistant-open-state";
import { useMessageContentScroll } from "./use-message-content-scroll";
import { MessageTranslationBar } from "@/components/messages/message-translation-bar";
import { translationAvailability } from "@/components/messages/message-translation-utils";
import { useMessageTranslation } from "@/components/messages/use-message-translation";
import { SummarizeButton, ThreadSummaryCard } from "@/components/messages/thread-summary-card";
import { ConversationNotes, useReaderNotesAction } from "@/components/messages/conversation-notes";
import { useConversationNotes } from "@/components/messages/use-conversation-notes";
import { useThreadSummary } from "@/components/messages/use-thread-summary";
import { showsCurrentSummary } from "@/components/messages/thread-summary-utils";
import { useT } from "@/lib/i18n/use-t";
import { MailingListNotice } from "@/components/messages/mailing-list-notice";
import { SenderAuthWarningNotice } from "@/components/messages/sender-auth-warning";
import { SenderAuthBadge } from "@/components/messages/sender-auth-badge";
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
	const { visible: messageListVisible } = useMessageListVisibility();
	usePageLoading(loading);
	const thread = useMessageThread(messageId);
	const assistantVisible = useAssistantOpen();
	const isAnyPanelVisible = messageListVisible || assistantVisible;
	const { scrollRef, handleScroll } = useMessageContentScroll(messageId, loading);
	const summary = useThreadSummary(messageId, "thread");
	const notes = useConversationNotes(messageId);
	const notesAction = useReaderNotesAction(notes);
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
		const complete = shown && cachedData.attachments !== undefined;

		async function loadMessage(): Promise<MessageDetailResponse | null> {
			// One request for the message and its conversation; the conversation hook shares it.
			const { ok, data: response } = await fetchReaderThread(messageId);
			// The detail call answers on its own (and says why it cannot).
			if (!ok) return fetchMessageDetail(messageId);
			const built = detailFromThread(messageId, response);
			if (!built) return fetchMessageDetail(messageId);
			const detail = withLocalRead(messageId, built);
			rememberMessageDetail(messageId, detail, sessionKey);
			return detail;
		}

		void loadMessage()
			.catch(() => (shown ? null : fetchMessageDetail(messageId)))
			.then((nextData) => {
				if (cancelled || complete || !nextData) return;
				// Dropped, and asked again for the account signed in now, instead of leaving the skeleton up.
				if (getClientSessionKey() !== sessionKey) return setSessionRetry((value) => value + 1);
				// The body stays usable when the rest is unavailable.
				if (shown && nextData.error) return;
				setData(nextData);
				setLoading(false);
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
		return <MessageDetailSkeleton />;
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
	const ccEntries = splitEmailAddressList(message.ccAddr);
	const bccEntries = splitEmailAddressList(message.bccAddr);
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
	return (
		<InlineComposerHost messageId={message.id}>
			<div className="@container sticky top-0 z-40 flex min-h-14 items-center gap-1 border-b border-neutral-200 bg-white px-3">
				<MessageReadingHeaderButton />
				<MessageDetailNavigation messageId={message.id} unread={message.direction === "inbound" && !message.read} />
				{/* On a phone this space goes to the reader toolbar instead (message-actions.tsx is `max-md:flex-1`
				there). On desktop its width is the room the toolbar may still use (use-reader-toolbar-overflow.ts). */}
				<span {...{ [READER_TOOLBAR_SPACER_ATTR]: "" }} className="min-w-0 flex-1 max-md:hidden" />
				<SummarizeButton controller={summary} />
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
					notes={notesAction}
				/>
				<AssistantButton testId="assistant-button-reader" />
			</div>

			<div
				ref={scrollRef}
				data-reader-scroll
				onScroll={handleScroll}
				className="h-full overflow-y-auto overscroll-contain scrollbar-gutter-stable flex-1 min-h-0"
			>
				{!message.read && <MarkAsRead messageId={message.id} />}

				<ReaderThreadHeader
					subject={translation.shown?.subject ?? message.subject ?? "(no subject)"}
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
				<OneTimeCodeChip code={oneTimeCode} alignWide={!isAnyPanelVisible} />
				<ScreenerBanner message={message} mailbox={messageMailbox} alignWide={!isAnyPanelVisible} />
				<SendStateBanner message={message} alignWide={!isAnyPanelVisible} />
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
				<SenderAuthWarningNotice warning={senderAuthWarning} alignWide={!isAnyPanelVisible} />
				<MailingListNotice
					message={message}
					mailingList={data.mailingList}
					unsubscribeUrl={data.unsubscribeUrl}
					alignWide={!isAnyPanelVisible}
				/>
				<ConversationThread
					currentMessageId={message.id}
					threadId={message.threadId}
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
					hideTriageSummary={hideTriageSummary}
					remoteImagesShownIds={remoteImagesShownIds}
					onShowRemoteImages={showThreadRemoteImages}
					translationAvailability={threadTranslationState}
				/>
				{/* Every message of the conversation is a section under a hairline, as in Zero's reader. */}
				<article data-message-id={message.id} className="border-t border-neutral-200 px-4 py-6 sm:px-7">
					<div className="w-full">
						<div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 pb-5">
							<div className="flex min-w-0 items-start gap-3">
								<ContactAvatar
									mailboxId={message.mailboxId}
									address={message.fromAddr}
									name={fromName}
									// No avatar request for a sender who has none; a reply without the flag (an older server) still tries.
									hasManagedAvatar={message.direction === "inbound" && message.fromContactHasAvatar !== false}
									managedAvatarUrl={
										message.direction === "outbound" && message.mailboxId
											? `/api/mailboxes/${message.mailboxId}/avatar`
											: undefined
									}
									className="mt-2"
								/>
								<div className="flex-1 min-w-0">
									<p className="text-sm text-neutral-900 mt-1.25 flex flex-row items-center gap-1 w-full  overflow-hidden">
										<b dir="auto" className="min-w-0 whitespace-nowrap">
											<ContactCard
												mailboxId={message.mailboxId}
												address={message.fromAddr}
												name={fromName}
												ownAddress={ownAddress}
												ownAddresses={ownAddresses}
												tooltip={false}
												triggerClassName="block max-w-full truncate rounded-sm text-start hover:underline"
											>
												{fromName}
											</ContactCard>
										</b>{" "}
										<span dir="ltr" className="text-neutral-500 text-xs flex-1 overflow-hidden text-ellipsis min-w-0">
											&lt;{fromAddress}&gt;
										</span>
										<SenderAuthBadge warning={senderAuthWarning} className="shrink-0" />
									</p>
									<p className="text-xs text-neutral-500">
										{t("to")}{" "}
										<RecipientList
											entries={toEntries}
											mailboxId={message.mailboxId}
											style={showFullRecipientAddresses ? "full" : "address"}
										/>
									</p>
									{ccEntries.length > 0 && (
										<p className="text-xs text-neutral-500">
											{t("cc")}{" "}
											<RecipientList
												entries={ccEntries}
												mailboxId={message.mailboxId}
												style={showFullRecipientAddresses ? "full" : "address"}
											/>
										</p>
									)}
									{bccEntries.length > 0 && (
										<p className="text-xs text-neutral-500">
											{t("bcc")}{" "}
											<RecipientList
												entries={bccEntries}
												mailboxId={message.mailboxId}
												style={showFullRecipientAddresses ? "full" : "address"}
											/>
										</p>
									)}
								</div>
							</div>
							<div className="flex shrink-0 items-center gap-2">
								<ViaAccountChip
									message={{
										direction: message.direction,
										via: message.via ?? thread.messages.find((entry) => entry.id === message.id)?.via,
									}}
									filter
								/>
								<p className="text-xs">
									{formatUserDate(message.createdAt, {
										month: "short",
										day: "2-digit",
										year: "numeric",
										hour: "2-digit",
										minute: "2-digit",
									})}
								</p>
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
							</div>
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
						{cloudAttachmentResult.attachments.length > 0 && (
							<section className="mt-6">
								<h2 className="mb-2 text-sm text-neutral-500">
									{t("Cloud files ({count})", { count: cloudAttachmentResult.attachments.length })}
								</h2>
								<div className="grid gap-2 sm:grid-cols-2">
									{cloudAttachmentResult.attachments.map((attachment) => (
										<a
											key={attachment.id}
											href={attachment.url}
											target="_blank"
											rel="noreferrer"
											className="flex items-center gap-3 rounded-lg border border-neutral-200 p-3 text-start hover:border-blue-200 hover:bg-blue-50/40"
										>
											<Cloud className="h-5 w-5 shrink-0 text-blue-600" />
											<span className="min-w-0 flex-1">
												<span className="block truncate text-sm font-medium text-neutral-900">
													{attachment.filename}
												</span>
												<span className="block text-xs text-neutral-500">
													{t("Open from {provider}", { provider: attachment.provider })}
												</span>
											</span>
											<ExternalLink className="h-4 w-4 shrink-0 text-neutral-400" aria-hidden="true" />
											<span className="sr-only"> {t("(opens in a new tab)")}</span>
										</a>
									))}
								</div>
							</section>
						)}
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
					threadId={message.threadId}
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
					hideTriageSummary={hideTriageSummary}
					remoteImagesShownIds={remoteImagesShownIds}
					onShowRemoteImages={showThreadRemoteImages}
					translationAvailability={threadTranslationState}
				/>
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
		</InlineComposerHost>
	);
}
