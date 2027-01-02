"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Paperclip } from "lucide-react";
import { ComposeHeader, composeTitle } from "./compose-header";
import { useRouter } from "next/navigation";
import hotToast from "react-hot-toast";
import { useGlass } from "@/components/glass/use-glass-inbox";
import { Label } from "@/components/ui/label";
import { useKeyChanged } from "@/hooks/use-synced-state";
import { authFetch } from "@/lib/auth/client";
import { hasLeftAccount, tabAccount } from "@/lib/auth/tab-account";
import { formatEmailAddress, getEmailAddress } from "@/lib/email/address";
import { cn } from "@/lib/utils";
import { SendReview } from "@/components/agent/send-review";
import type { OpenedSendReview } from "@/components/agent/send-review-types";
import { buildSendFormData, fetchDraft, postSend } from "./utils";
import { ComposeAttachmentList } from "./compose-attachment-list";
import { useComposerFiles } from "./use-composer-files";
import { SendPreview } from "./send-preview";
import {
	composeFrameAria,
	composeFrameClass,
	composerZone,
	useComposerBesideAssistant,
	useDraftBodyFocus,
} from "./compose-frame";
import { useComposerZone } from "@/components/ui/toast-zone";
import { useDockedSend } from "./use-docked-send";
import { offerUndoSend, undoHeldSend } from "./undo-send-store";
import { useCompose } from "./compose-context";
import { ComposeFromRow } from "./compose-from-row";
import { ComposeRecipients } from "./compose-recipients";
import { ComposeAttachButton, ComposeSendButtons, ComposeToolbarEnd, ComposeUndoHint } from "./compose-toolbar";
import { useComposerRecall } from "./use-composer-recall";
import { lookAfterMessage } from "./outgoing-message";
import { releasingHold } from "./use-send-holds-utils";
import type { SendHold } from "./use-send-holds-types";
import { composeProblem } from "./compose-validation-utils";
import type { ComposeProblem } from "./compose-validation-types";
import { ComposeLastingNotices, ComposeToast, useComposeToast, type ComposeToastState } from "./compose-toast";
import { SendingBar } from "./undo-send-bar";
import { useSendingSettings } from "./use-sending-settings";
import { heldSend } from "./undo-send-utils";
import type { PendingUndoSnapshot, SentAnswer } from "./undo-send-types";
import { SubjectField } from "./subject-field";
import { linkifyOutgoingHtml } from "@/lib/email/linkify-dom-utils";
import { RichTextEditor } from "./rich-text-editor";
import {
	applyMailboxSignatureHtml,
	hasMeaningfulHtml,
	htmlToPlainText,
	joinQuotedHtml,
	resolveAutoDirections,
	splitStoredDraftHtml,
} from "./rich-text-utils";
import { headerToRecipients, recipientsToHeader } from "./recipient-utils";
import { withoutAttachmentIds } from "./draft-autosave-utils";
import { backInComposer, buildDraftSnapshot, threadingFields } from "./draft-snapshot-utils";
import { useDraftAutosave, type UnsavedDraft } from "./use-draft-autosave";
import { useDraftLoad } from "./use-draft-load";
import { useTextOnlyQuote } from "./use-text-only-quote";
import type { ClosedMessage } from "./closed-message-types";
import { closedMessageOf } from "./closed-message-utils";
import { pickFromAddress, useComposeMailbox } from "./use-compose-mailbox";
import { mailboxSendableAddresses, senderOptionsFor, sentToastMessage } from "./sender-options-utils";
import type {
	ComposeAttachment,
	ComposeDraft,
	ComposeDraftPayload,
	ComposeDraftSnapshot,
	ComposeSendOptions,
	ComposeStoredAttachment,
	ComposeThreading,
} from "./types";
import type { ComposeAttachmentPolicy } from "./attachment-policy-types";
import { refusedAttachments } from "./compose-attachment-utils";
import { displayedPictureHtml } from "./composer-picture-utils";
import { useComposePictures } from "./use-compose-pictures";
import { requestAgentReview } from "./agent-review-request";
import { deleteSentDraft } from "./delete-sent-draft";
import { sayGone } from "./draft-save";
import { draftSeen } from "./draft-versions";
import { useSendingMessage, type SendingMessage } from "./use-sending-message";
import { useUnsavedNotice } from "./use-unsaved-notice";
import { REMOVAL_LIMIT_MS, usePendingRemovals, type StripPictures } from "./use-pending-removals";
import { announceDraftRemoved } from "./draft-removed";
import type { InlineComposerActions } from "./inline-composer-types";
import { useInlineSendLifecycle } from "./use-inline-send-lifecycle";
import { suppressedAddresses, suppressedSendConfirmation, withConfirmed } from "./suppressed-recipients-utils";
import { requestConfirmation } from "@/components/ui/confirm-dialog-utils";
import { useT } from "@/lib/i18n/use-t";

export function ComposeForm({
	mode = "page",
	draftIdToLoad,
	onClose,
	inline,
	closedMessage,
}: {
	/** `inline` docks the composer under the open message in the reader (a reply), `popup` floats it. */
	mode?: "page" | "popup" | "inline";
	draftIdToLoad?: string | null;
	onClose?: () => void;
	/** The docked reply's ways out, by draft id (inline-reply-composer.tsx). */
	inline?: InlineComposerActions;
	/** A message closed before its draft held it, which this composer takes in place of the stored draft. */
	closedMessage?: ClosedMessage | null;
}) {
	const t = useT();
	const router = useRouter();
	const glass = useGlass();
	const { recall, holdForSend } = useCompose();
	// The glass sheet says an address problem under its field; the classic composer keeps its toast.
	const [problem, setProblem] = useState<ComposeProblem | null>(null);
	const { selectedMailbox, setSelectedMailbox, mailboxes, defaultFrom, rememberFrom } = useComposeMailbox();
	const [draftId, setDraftId] = useState<string | null>(null);
	const [agentRevision, setAgentRevision] = useState<number | null>(null);
	const [agentReview, setAgentReview] = useState<OpenedSendReview | null>(null);
	const [to, setTo] = useState<string[]>([]);
	const [cc, setCc] = useState<string[]>([]);
	const [bcc, setBcc] = useState<string[]>([]);
	const [showCc, setShowCc] = useState(false);
	const [showBcc, setShowBcc] = useState(false);
	const [threading, setThreading] = useState<ComposeThreading | null>(null);
	const [subject, setSubject] = useState("");
	// The body is HTML; quoted/forwarded content is kept aside and folded.
	const [html, setHtml] = useState("");
	const [quotedHtml, setQuotedHtml] = useState<string | null>(null);
	// Set once Write with Kite inserts text; the draft save records it, so a reopened draft still counts at send.
	const [aiAssisted, setAiAssisted] = useState(false);
	const [attachments, setAttachments] = useState<ComposeAttachment[]>([]);
	// Attachments the draft holds server-side, pictures in the text included: a forward's and the autosave's.
	const [storedAttachments, setStoredAttachments] = useState<ComposeStoredAttachment[]>([]);
	const [attachmentPolicy, setAttachmentPolicy] = useState<ComposeAttachmentPolicy>({
		maxMb: 25,
		cloudThresholdBytes: 3_000_000,
		cloudLinks: true,
	});
	const [modalMode, setModalMode] = useState(false);
	const [minimized, setMinimized] = useState(false);
	const besideAssistant = useComposerBesideAssistant({ mode, minimized, modalMode }, setMinimized);
	const [toast, setToast] = useComposeToast();
	const [unsaved, setUnsaved] = useState<UnsavedDraft | null>(null);
	const [loading, setLoading] = useState(false);
	// What was kept when a composer for this message closed: it is newer than the stored draft, which it replaces.
	const takenIn = useRef<ClosedMessage | null>(null);
	const draftLoad = useDraftLoad(closedMessage?.key ?? draftIdToLoad, {
		// Looked up only now: the composer that closes as this one opens has handed its message over by then.
		load: async () => {
			takenIn.current = takeIn(draftIdToLoad, closedMessage);
			return takenIn.current?.draft ?? (await fetchDraft(draftIdToLoad as string));
		},
		apply: (draft) => {
			applyDraft(draft);
			const kept = takenIn.current;
			if (!kept) {
				draftSeen(draft.id, draft.version);
				return markOpened();
			}
			setAttachments(kept.files);
			setAiAssisted(kept.aiAssisted);
			setScheduledAt(kept.scheduledAt);
		},
		gone: (message) => setToast({ type: "error", message }),
	});
	// The mailbox a loaded draft was written in, until it has been selected: once, not whenever the user switches From.
	const [loadedDraftMailboxId, setLoadedDraftMailboxId] = useState<string | null>(null);
	// The draft counts as loading until its mailbox is selected, so the signature swap never sees the mailbox
	// that happened to be selected when the draft opened (it would add that signature next to the draft's own).
	const draftMailboxPending =
		!!loadedDraftMailboxId &&
		selectedMailbox?.id !== loadedDraftMailboxId &&
		mailboxes.some((mailbox) => mailbox.id === loadedDraftMailboxId);
	const loadingDraft = draftLoad.waiting || draftMailboxPending;
	// Pinned once per loaded draft: let go as soon as its mailbox is selected, so a different From sticks.
	if (loadedDraftMailboxId && selectedMailbox?.id === loadedDraftMailboxId) setLoadedDraftMailboxId(null);
	const formRef = useDraftBodyFocus(draftIdToLoad ?? closedMessage?.key, loadingDraft);
	const [deletingDraft, setDeletingDraft] = useState(false);
	const [scheduledAt, setScheduledAt] = useState<Date | null>(null);
	const [scheduleInvalid, setScheduleInvalid] = useState(false);
	const [loadedDraftFrom, setLoadedDraftFrom] = useState<string | null>(null);
	const [chosenFrom, setSelectedFrom] = useState("");
	const { settings: sendingSettings } = useSendingSettings();
	const [previewOpen, setPreviewOpen] = useState(false);
	// The message sent from here is in its undo window, and this composer waits behind its bar.
	const [undoOffered, setUndoOffered] = useState(false);
	const [sending, setSending] = useState<{ scheduled: boolean } | null>(null);
	const [undoRequestedWhileSending, setUndoRequestedWhileSending] = useState(false);
	const undoRequested = useRef(false);
	const removals = usePendingRemovals();
	const { beginSending, doubt } = useSendingMessage(inline?.shown);
	const attachmentInput = useRef<HTMLInputElement | null>(null);
	const attachButton = useRef<HTMLButtonElement | null>(null);
	const previousSignature = useRef("");
	// The mailbox whose signature the body has, or had before the person changed it.
	const [signedFor, setSignedFor] = useState<string | null>(null);

	const senderAddresses = useMemo(
		() => (selectedMailbox ? mailboxSendableAddresses(selectedMailbox) : []),
		[selectedMailbox],
	);
	const senderOptions = useMemo(() => senderOptionsFor(mailboxes), [mailboxes]);
	// An assistant draft stays in its mailbox: the server refuses to move it.
	const isOtherMailbox = (option: { mailbox: { id: string } }) =>
		agentRevision !== null && option.mailbox.id !== selectedMailbox?.id;
	// A loaded draft's From wins once, as soon as its address is among the available ones; after that the user's choice stays.
	const loadedDraftFromChanged = useKeyChanged(loadedDraftFrom);
	const senderAddressesChanged = useKeyChanged(senderAddresses);
	if (
		(loadedDraftFromChanged || senderAddressesChanged) &&
		loadedDraftFrom &&
		senderAddresses.includes(loadedDraftFrom)
	) {
		setSelectedFrom(loadedDraftFrom);
		setLoadedDraftFrom(null);
	}
	const selectedFrom = pickFromAddress(senderAddresses, [chosenFrom, defaultFrom]);
	const kiteComposer = { html, setHtml, subject, to, threading, onInserted: () => setAiAssisted(true) };
	// A connected address sends under the account's own name when it has one (the server decides in the end).
	const fromIdentity = selectedMailbox?.externalIdentities?.find((identity) => identity.address === selectedFrom);
	const fromAddr =
		selectedMailbox && selectedFrom
			? formatEmailAddress(selectedFrom, fromIdentity?.displayName ?? selectedMailbox.displayName)
			: "";

	// The From domain's sending provider decides whether big files become download links.
	useEffect(() => {
		let active = true;
		const query = selectedFrom ? `?from=${encodeURIComponent(selectedFrom)}` : "";
		void authFetch(`/api/attachment-policy${query}`, { cache: "no-store" })
			.then(async (response) => {
				if (response.ok && active) setAttachmentPolicy((await response.json()) as ComposeAttachmentPolicy);
			})
			.catch(() => {});
		return () => {
			active = false;
		};
	}, [selectedFrom]);

	const draftSnapshot = useMemo(
		(): ComposeDraftSnapshot | null =>
			buildDraftSnapshot({
				mailboxId: selectedMailbox?.id,
				signature: selectedMailbox?.signature,
				from: fromAddr,
				loadingDraft,
				to,
				cc,
				bcc,
				subject,
				html,
				quotedHtml,
				threading,
				attachments,
				aiAssisted,
				agentRevision,
			}),
		[
			agentRevision,
			aiAssisted,
			attachments,
			bcc,
			cc,
			fromAddr,
			html,
			loadingDraft,
			quotedHtml,
			selectedMailbox?.id,
			selectedMailbox?.signature,
			subject,
			threading,
			to,
		],
	);
	const autosave = useDraftAutosave(
		draftSnapshot,
		{ setDraftId, setAttachments, setStoredAttachments, reportError: setToast, setUnsaved },
		{
			// Preparing or showing an assistant draft's send review: a save now would void the review.
			paused: agentRevision !== null && (loading || agentReview !== null),
			ready: !!selectedMailbox && signedFor === selectedMailbox.id,
			describe: (snapshot, id, stored) =>
				closedMessageOf(snapshot, id, {
					account: tabAccount(),
					attachments: [...storedAttachments, ...stored],
					agent: agentRevision === null ? null : { revision: agentRevision, scheduledAt },
					scheduledAt,
				}),
		},
	);
	const { draftSaves, storedUploads, cancelPendingSave, saveAll, save, takeIn, leaveEarlier, markOpened, takeUp } =
		autosave;
	const pictures = useComposePictures({ draftId: draftSaves.draftId ?? draftId, files: storedAttachments, html });

	const textOnlyQuote = useTextOnlyQuote({
		quotedHtml,
		setQuotedHtml,
		withoutRemovedFiles: pictures.withoutRemoved,
	});

	const unsavedNotices = useUnsavedNotice({
		unsaved,
		setUnsaved,
		draftId: draftSaves.draftId ?? draftId,
		storedAttachments,
		lost: closedMessage?.lost,
		autosave,
		formRef,
		showDraft(draft) {
			setAttachments([]);
			setAiAssisted(false);
			applyDraft(draft);
		},
		listFiles: setStoredAttachments,
		leaveDraft(recovered, gone) {
			for (const strip of gone.map(pictures.forget)) {
				setHtml(strip);
				setQuotedHtml((current) => current && strip(current));
			}
			setAttachments((current) => [...recovered, ...current]);
			setStoredAttachments([]);
			setDraftId(null);
			setAgentRevision(null);
		},
		reportError: setToast,
	});

	const { sentInline, setSentInline, sentDraftIdRef } = useInlineSendLifecycle(inline, formRef, {
		sending: !!sending,
		pendingUndo: undoOffered,
		toast: !!toast,
	});
	useComposerZone(sentInline ? null : composerZone({ mode, minimized, modalMode }, besideAssistant));

	const docked = useDockedSend({ inline: mode === "inline", undone: takeBack, over: endUndoWindow });
	useComposerRecall({ recall, mode, formRef, hasContent: !!draftSnapshot || !!draftId, setMinimized });

	/** The new window opens the stored draft, so what could not be saved would be lost in it: then this one stays. */
	async function popOutSaved() {
		if (await saveAll()) inline?.popOut(draftSaves.draftId ?? draftId);
		else setToast({ type: "error", message: t("Could not save the draft") });
	}

	/** Puts the draft this composer was opened for into its fields. */
	function applyDraft(draft: ComposeDraft) {
		// A message that was never saved has no draft yet.
		draftSaves.reset(draft.id || null);
		setDraftId(draft.id || null);
		setAgentRevision(draft.agent?.revision ?? null);
		setScheduledAt(draft.agent?.scheduledAt ? new Date(draft.agent.scheduledAt) : null);
		setTo(headerToRecipients(draft.toAddr));
		const draftCc = headerToRecipients(draft.ccAddr);
		const draftBcc = headerToRecipients(draft.bccAddr);
		setCc(draftCc);
		setBcc(draftBcc);
		setShowCc(draftCc.length > 0);
		setShowBcc(draftBcc.length > 0);
		setThreading(
			draft.inReplyTo || draft.threadId
				? {
						inReplyTo: draft.inReplyTo ?? null,
						references: draft.references ?? null,
						threadId: draft.threadId ?? null,
					}
				: null,
		);
		setSubject(draft.subject ?? "");
		const stored = splitStoredDraftHtml(draft.htmlBody, draft.textBody);
		setHtml(stored.body);
		setQuotedHtml(stored.quoted);
		setStoredAttachments(draft.attachments ?? []);
		setLoadedDraftMailboxId(draft.mailboxId);
		setLoadedDraftFrom(getEmailAddress(draft.fromAddr).toLowerCase());
	}

	useEffect(() => {
		if (!loadedDraftMailboxId) return;
		if (selectedMailbox?.id === loadedDraftMailboxId) return;

		const draftMailbox = mailboxes.find((mailbox) => mailbox.id === loadedDraftMailboxId);
		if (draftMailbox) setSelectedMailbox(draftMailbox);
	}, [loadedDraftMailboxId, mailboxes, selectedMailbox?.id, setSelectedMailbox]);

	useEffect(() => {
		if (loadingDraft) return;
		const nextSignature = selectedMailbox?.signature ?? "";
		// Read now: React may run the updater after the line below, when the ref already holds the new signature.
		const previous = previousSignature.current;
		setHtml((current) => applyMailboxSignatureHtml(current, previous, nextSignature));
		previousSignature.current = nextSignature;
		setSignedFor(selectedMailbox?.id ?? null);
	}, [loadingDraft, selectedMailbox?.id, selectedMailbox?.signature]);

	function onSubmit(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		void startSend();
	}

	function startSend(options: ComposeSendOptions = {}) {
		return releasingHold(holdForSend, (takeHold) => submitMessage(takeHold, options));
	}

	async function submitMessage(
		takeHold: () => SendHold,
		{ skipPreview = false, confirmedSuppressed }: ComposeSendOptions,
	) {
		const found = composeProblem({ to, cc, bcc, html, quotedHtml, scheduleInvalid, scheduledAt });
		if (found) {
			showProblem(found);
			return;
		}
		setProblem(null);
		const isAgentDraft = !!draftId && agentRevision !== null;
		if (!isAgentDraft && !skipPreview && sendingSettings.previewEnabled) {
			setPreviewOpen(true);
			return;
		}
		// An assistant draft goes to its review instead; anything else keeps the composer slot until the server answers.
		const hold = isAgentDraft ? null : takeHold();
		hold?.draft(draftSaves.draftId ?? draftId);
		const sender = tabAccount();
		const outgoing = isAgentDraft ? null : lookAfterMessage(draftSaves, save, draftSnapshot);
		// From here until the answer the message is kept there: no wait below may end with it nowhere.
		const message = beginSending(draftSnapshot, autosave.describer(), draftSaves.draftId ?? draftId);
		autosave.handOver(message.goneOn);
		setLoading(true);
		// A file being removed is gone before the send, or it would still go out. A failed removal has said so.
		const strip = await removals.settle();
		if (!strip) {
			outgoing?.forget();
			if (message.refused(t("Could not remove attachment"), draftSaves.draftId ?? draftId)) takeUp();
			return setLoading(false);
		}
		message.strip(strip);
		// A composer closed on this message may still be saving it: its files are waited for, its text is in this request.
		const earlierDraftId = await leaveEarlier(attachments);
		cancelPendingSave();
		// A review is of the draft as it is stored, so there every save counts.
		if (isAgentDraft) await draftSaves.idle();
		else await autosave.settleForSend();
		// Signed out meanwhile: the draft was saved, and this must not go out as anyone else.
		if (hasLeftAccount(sender)) return message.over();
		const currentDraftId = draftSaves.draftId ?? earlierDraftId;
		hold?.draft(currentDraftId);
		const unsent = withoutAttachmentIds(attachments, storedUploads);
		// Read before the wait: a file removed during it takes its pictures with it here too.
		const authored = strip(html);
		const quoted = quotedHtml && strip(quotedHtml);
		// Only what the author wrote is linked, never the quoted or forwarded original.
		// `auto` becomes the direction it resolves to, for mail clients that do not read it; the draft and the preview keep `auto`.
		const fullHtml = resolveAutoDirections(joinQuotedHtml(linkifyOutgoingHtml(authored), quoted));
		if (draftId && agentRevision !== null) return openAgentReview(draftId, fullHtml, message);
		// The composer clears and the preview closes straight away; the request
		// finishes behind the sending bar, and a failure puts everything back.
		const recipients = { to, cc, bcc, showCc, showBcc };
		const snapshot: PendingUndoSnapshot = { ...recipients, threading, subject, html: authored, quotedHtml: quoted };
		const sent = { draftId: currentDraftId, attachments: unsent, scheduledAt, sender };
		const body = buildSendFormData({
			attachments: unsent,
			from: fromAddr,
			to: recipientsToHeader(to),
			cc: recipientsToHeader(cc),
			bcc: recipientsToHeader(bcc),
			subject,
			text: htmlToPlainText(fullHtml),
			html: fullHtml,
			mailboxId: selectedMailbox?.id,
			threading: threading ?? undefined,
			draftId: currentDraftId,
			scheduledAt,
			aiAssisted,
			confirmedSuppressed,
		});
		undoRequested.current = false;
		setUndoRequestedWhileSending(false);
		setPreviewOpen(false);
		setSending({ scheduled: !!scheduledAt });
		setSentInline(mode !== "page");
		sentDraftIdRef.current = currentDraftId;
		autosave.requestLeaves();
		resetComposer();
		outgoing?.leaves(currentDraftId);

		const { ok, status, data, reason } = await postSend(body);
		setSending(null);
		setLoading(false);

		if (!ok) {
			setSentInline(false);
			const left = outgoing?.refused() ?? { draftId: sent.draftId, kept: false };
			const files = message.storedFiles(left.draftId);
			// Out of sight meanwhile: its notice says it, and gives the message back.
			if (!message.refused(reason, left.draftId)) return hold?.done(false);
			restoreComposer(backInComposer(snapshot, message.later()), left.draftId, left.kept);
			setAttachments(withoutAttachmentIds(message.later()?.attachments ?? sent.attachments, storedUploads));
			// The draft is not there any more, which the notice in the composer is about.
			if (status === 404 && left.draftId) sayGone({ setUnsaved });
			void loadStoredAttachments(left.draftId, files, data.missing);
			setScheduledAt(sent.scheduledAt);
			hold?.done(false);
			// An address that bounced or complained before: asked once, then sent again with it confirmed.
			const listed = suppressedAddresses(status, data);
			if (listed) {
				if (await requestConfirmation(suppressedSendConfirmation(listed)))
					void startSend({ skipPreview: true, confirmedSuppressed: withConfirmed(confirmedSuppressed, listed) });
				return;
			}
			if (reason) setToast({ type: "error", message: reason });
			return;
		}
		message.over();
		// Of the draft that was sent; an undone message gets another one.
		autosave.setOtherVersion(null);
		rememberFrom(selectedMailbox, selectedFrom);
		const sentDraftId = outgoing?.accepted() ?? null;
		if (sentDraftId) {
			announceDraftRemoved(sentDraftId);
			void deleteSentDraft(sentDraftId);
		}
		window.dispatchEvent(new CustomEvent("kite:messages-changed", { detail: { changedIds: [] } }));

		// Undo pressed before the answer: this composer takes the message back, so nothing else may replace it.
		const takingBack = undoRequested.current;
		finishSend(data, snapshot, sent.sender, message.attended());
		hold?.done(!takingBack, true);
	}

	/** An assistant draft is not sent from here: it is saved as it stands and its send review opens. */
	async function openAgentReview(draftId: string, fullHtml: string, message: SendingMessage) {
		try {
			const payload: ComposeDraftPayload = {
				mailboxId: selectedMailbox?.id,
				from: fromAddr,
				to: recipientsToHeader(to),
				cc: recipientsToHeader(cc),
				bcc: recipientsToHeader(bcc),
				subject,
				html: fullHtml,
				text: htmlToPlainText(fullHtml),
				...threadingFields(threading),
			};
			const review = await requestAgentReview(draftId, payload, attachments, scheduledAt, {
				stored(rows) {
					setStoredAttachments((current) => [...current, ...rows]);
					setAttachments([]);
				},
				autosave,
				saved: setAgentRevision,
				missing: (ids) => loadStoredAttachments(draftId, storedAttachments, ids),
			});
			if (!message.attended()) hotToast(t("The message was not sent. It is saved in Drafts."));
			message.over(draftId);
			setAgentReview(review);
		} catch (cause) {
			const reason = cause instanceof Error ? cause.message : t("Could not review draft");
			if (!message.refused(reason, draftId)) return;
			takeUp();
			setToast({ type: "error", message: reason });
		} finally {
			setLoading(false);
		}
	}

	function showProblem(found: ComposeProblem) {
		if (found.closePreview) setPreviewOpen(false);
		const field = glass ? found.field : null;
		setProblem(field ? found : null);
		if (!field) {
			setToast({ type: "error", message: found.message });
			return;
		}
		formRef.current?.querySelector<HTMLElement>(`#${mode}-${field}`)?.focus();
	}

	/**
	 * The undo bar is the page's (undo-send-store.ts). A docked reply, and a composer whose Undo came before the answer,
	 * wait behind it to take the message back; any other composer closes.
	 */
	function finishSend(data: SentAnswer, snapshot: PendingUndoSnapshot, sender: string | null, attended: boolean) {
		const pending = heldSend(data, snapshot);
		if (pending && (undoRequested.current || mode === "inline")) {
			setUndoOffered(true);
			offerUndoSend(pending, sender, docked);
			if (undoRequested.current) void undoHeldSend(pending.messageId);
			return;
		}
		if (mode === "inline" && attended) {
			setToast({ type: "success", message: sentToastMessage(data) });
			return;
		}
		if (pending) offerUndoSend(pending, sender);
		else hotToast.success(sentToastMessage(data));
		// Out of sight meanwhile: what is on screen now is not this composer's to leave.
		if (!attended) return;
		if (onClose) onClose();
		else router.push("/sent");
	}

	function resetComposer() {
		setProblem(null);
		setUnsaved(null);
		cancelPendingSave();
		draftSaves.reset(null);
		setDraftId(null);
		setTo([]);
		setCc([]);
		setBcc([]);
		setShowCc(false);
		setShowBcc(false);
		setThreading(null);
		setStoredAttachments([]);
		setSubject("");
		setHtml(applyMailboxSignatureHtml("", "", selectedMailbox?.signature));
		setAiAssisted(false);
		setQuotedHtml(null);
		setAttachments([]);
		setScheduledAt(null);
		setScheduleInvalid(false);
	}

	/** `kept`: the draft queue is already saving this message, to a draft whose id may still be on its way. */
	function restoreComposer(snapshot: PendingUndoSnapshot, nextDraftId: string | null, kept = false) {
		cancelPendingSave();
		takeUp();
		if (!kept) draftSaves.reset(nextDraftId);
		setDraftId(nextDraftId);
		setTo(snapshot.to);
		setCc(snapshot.cc);
		setBcc(snapshot.bcc);
		setShowCc(snapshot.showCc);
		setShowBcc(snapshot.showBcc);
		setThreading(snapshot.threading);
		setSubject(snapshot.subject);
		setHtml(snapshot.html);
		setQuotedHtml(snapshot.quotedHtml);
	}

	/** The held message is a draft again; this composer goes on with it, so edits and a later send use its attachments. */
	async function takeBack(draftId: string, snapshot: PendingUndoSnapshot) {
		setUndoOffered(false);
		restoreComposer(snapshot, draftId);
		setSentInline(false);
		inline?.undone(draftId);
		setAttachments([]);
		await loadStoredAttachments(draftId, []);
		setToast({ type: "success", message: t("Sending undone") });
		window.dispatchEvent(new CustomEvent("kite:messages-changed", { detail: { changedIds: [] } }));
	}

	/** The message this composer waited for went out or is gone. A docked reply finishes once its notice was read. */
	function endUndoWindow(message: ComposeToastState) {
		setUndoOffered(false);
		if (mode === "popup") {
			// Hidden since Send: left open it would be an invisible composer.
			if (message) (message.type === "error" ? hotToast.error : hotToast.success)(message.message);
			onClose?.();
			return;
		}
		setToast(message);
	}

	/**
	 * `known`: what the draft held before, for when it cannot be read. `lost`: files a refused send named, which are
	 * listed even when the text names them, so they can be removed.
	 */
	async function loadStoredAttachments(id: string | null, known: ComposeStoredAttachment[], lost?: string[]) {
		setStoredAttachments(id ? known : []);
		if (!id) return;
		try {
			const draft = await fetchDraft(id);
			setStoredAttachments(autosave.withoutRemoved(draft.attachments ?? []));
			if (lost) pictures.markLost(lost);
		} catch {
			// The files known are listed: none may go out, or stay behind, unseen.
		}
	}

	async function deleteDraftAndClose() {
		const earlierDraftId = await leaveEarlier();
		cancelPendingSave();
		setDeletingDraft(true);
		// Waits for a save in flight, so a draft it is still creating is not left behind.
		const id = (await draftSaves.cancel()) ?? earlierDraftId;

		if (id) {
			let deleted = false;
			try {
				const res = await authFetch(`/api/drafts/${id}`, { method: "DELETE" });
				// Already gone (deleted in another tab, or sent) is what the user asked for.
				deleted = res.ok || res.status === 404;
			} catch {
				// Not deleted, as far as is known.
			}
			if (!deleted) {
				// The message stays, so its words are saved, or said to be unsaved, like any other's.
				if (!draftSaves.draftId) draftSaves.reset(id);
				takeUp();
				if (draftSnapshot && agentRevision === null) void save(draftSnapshot);
				setDeletingDraft(false);
				setToast({ type: "error", message: t("Could not delete draft") });
				return;
			}
		}

		resetComposer();
		window.dispatchEvent(new CustomEvent("kite:messages-changed", { detail: { changedIds: [] } }));
		announceDraftRemoved(id);

		// A deleted reply is gone; nothing may offer to resume it.
		if (inline) return inline.finish(id);
		if (onClose) {
			onClose();
			return;
		}
		setDeletingDraft(false);
		router.push("/inbox");
	}

	function removeStoredAttachment(attachmentId: string) {
		removals.track(deleteStoredAttachment(attachmentId));
	}

	/** False when the server did not remove the file, which stays on the message. */
	async function deleteStoredAttachment(attachmentId: string): Promise<StripPictures | false> {
		const id = draftSaves.draftId;
		const file = storedAttachments.find((item) => item.id === attachmentId);
		if (!id || !file) return (value) => value;
		const res = await authFetch(`/api/drafts/${id}/attachments/${attachmentId}`, {
			method: "DELETE",
			signal: AbortSignal.timeout(REMOVAL_LIMIT_MS),
		}).catch(() => null);
		// Not found: the file is already gone (removed in another tab, or an earlier answer got lost).
		if (!res?.ok && res?.status !== 404) {
			setToast({ type: "error", message: t("Could not remove attachment") });
			return false;
		}
		autosave.fileRemoved(attachmentId);
		// Its picture goes with it, also from the quote and also when undo brings it back.
		const strip = pictures.forget(file);
		setHtml(strip);
		setQuotedHtml((current) => (current ? strip(current) : current));
		setStoredAttachments((current) => current.filter((item) => item.id !== attachmentId));
		return strip;
	}

	function addAttachments(files: FileList | File[] | null) {
		if (!files?.length) return;
		const nextFiles = Array.from(files);
		const refused = refusedAttachments(
			attachmentPolicy,
			[...storedAttachments.map((item) => item.size), ...attachments.map((attachment) => attachment.file.size)],
			nextFiles.map((file) => file.size),
			storedAttachments.length > pictures.listed.length,
		);
		if (refused) {
			setToast({ type: "error", message: refused });
			return;
		}

		setAttachments((current) => [...current, ...nextFiles.map((file) => ({ id: crypto.randomUUID(), file }))]);
		if (attachmentInput.current) attachmentInput.current.value = "";
	}

	function selectSender(value: string) {
		const option = senderOptions.find((item) => `${item.mailbox.id}|${item.address}` === value);
		if (!option || option.disabled || isOtherMailbox(option)) return;
		setSelectedFrom(option.address);
		if (selectedMailbox?.id !== option.mailbox.id) setSelectedMailbox(option.mailbox);
	}

	const attachmentContent = (attachments.length > 0 || storedAttachments.length > 0) && (
		<ComposeAttachmentList
			draftId={draftSaves.draftId ?? draftId}
			localAttachments={attachments}
			storedAttachments={pictures.listed}
			pictureSizes={storedAttachments.filter((file) => !pictures.listed.includes(file)).map((file) => file.size)}
			cloudThresholdBytes={attachmentPolicy.cloudThresholdBytes}
			cloudLinks={attachmentPolicy.cloudLinks}
			onFocusFallback={() => attachButton.current?.focus()}
			onRemoveLocal={(id) => setAttachments((current) => current.filter((item) => item.id !== id))}
			onRemoveStored={removeStoredAttachment}
		/>
	);

	const fileFrame = useComposerFiles({
		busy: loading || loadingDraft,
		minimized,
		addAttachments,
		attachmentNames: () => [
			...storedAttachments.map((item) => item.filename),
			...attachments.map((item) => item.file.name),
		],
	});

	const frameClass = composeFrameClass({ mode, minimized, modalMode }, besideAssistant);

	return (
		<>
			{agentReview && (
				<SendReview
					approvalId={agentReview.approvalId}
					snapshot={agentReview.snapshot}
					unfamiliarRecipients={agentReview.unfamiliarRecipients}
					onClose={() => setAgentReview(null)}
					onReviewAgain={() => {
						setAgentReview(null);
						void startSend();
					}}
					onSent={() => {
						setAgentReview(null);
						// A sent docked reply is finished, never resumable.
						if (inline) inline.finish(draftSaves.draftId ?? draftId);
						else if (onClose) onClose();
						else router.push("/sent");
					}}
				/>
			)}
			{previewOpen && (
				<SendPreview
					from={fromAddr}
					to={recipientsToHeader(to)}
					cc={recipientsToHeader(cc) || undefined}
					bcc={recipientsToHeader(bcc) || undefined}
					subject={subject}
					html={displayedPictureHtml(joinQuotedHtml(html, quotedHtml), pictures.editor.files)}
					attachmentNames={[
						...pictures.listed.map((item) => item.filename),
						...attachments.map((item) => item.file.name),
					]}
					scheduledAt={scheduledAt}
					busy={loading}
					onCancel={() => setPreviewOpen(false)}
					onConfirm={() => {
						void startSend({ skipPreview: true }).finally(() => setPreviewOpen(false));
					}}
				/>
			)}
			{sending && (
				<SendingBar
					undoRequested={undoRequestedWhileSending}
					onUndo={
						!sending.scheduled && sendingSettings.undoSeconds > 0
							? () => {
									undoRequested.current = true;
									setUndoRequestedWhileSending(true);
								}
							: undefined
					}
				/>
			)}
			{mode === "popup" && modalMode && !minimized && !sentInline && (
				<div className="fixed inset-0 z-40 bg-neutral-950/65" aria-hidden="true" />
			)}
			<ComposeToast toast={toast} />
			<form
				onSubmit={onSubmit}
				ref={formRef}
				// Mail shortcuts stay out of the composer, also when a button in it has the focus.
				data-shortcuts-off=""
				data-compose-sheet={mode}
				data-compose-state={minimized ? "minimized" : modalMode ? "modal" : "docked"}
				tabIndex={-1}
				inert={removals.waiting}
				className={cn(frameClass, "focus:outline-none", sentInline && "hidden")}
				{...composeFrameAria({ mode, minimized, modalMode })}
				onKeyDown={(event) => {
					if (event.key !== "Escape" || event.defaultPrevented) return;
					if (modalMode && !minimized) {
						event.preventDefault();
						setModalMode(false);
					} else if (inline) {
						// Collapses the reply; the autosave keeps the draft.
						event.preventDefault();
						inline.collapse(draftSaves.draftId ?? draftId);
					}
				}}
				{...fileFrame.frameHandlers}
			>
				{fileFrame.dragging && (
					<div
						className="pointer-events-none absolute inset-0 z-30 flex flex-col items-center justify-center gap-2 rounded-[inherit] border-2 border-dashed border-blue-500 bg-blue-500/20 text-neutral-900 dark:border-blue-400"
						aria-hidden="true"
					>
						<Paperclip className="size-6 text-blue-600 dark:text-blue-300" />
						<span className="text-sm font-medium">{t("Drop files to attach")}</span>
					</div>
				)}
				<ComposeHeader
					mode={mode}
					title={composeTitle({
						minimized,
						loadingDraft,
						loadFailed: !!draftLoad.failure,
						unsaved: !!unsaved,
						threading,
						subject,
						draftId,
					})}
					icon={threading?.inReplyTo ? "reply" : /^fwd?:/i.test(subject) ? "forward" : null}
					minimized={minimized}
					modalMode={modalMode}
					onToggleMinimized={() => {
						setMinimized((current) => !current);
						fileFrame.stopDragging();
					}}
					onToggleModal={() => {
						if (minimized) setMinimized(false);
						setModalMode((current) => !current);
					}}
					onPopOut={() => void popOutSaved()}
					onClose={inline ? () => inline.collapse(draftSaves.draftId ?? draftId) : onClose}
				/>
				<div className={cn("flex min-h-0 flex-1 flex-col", minimized && "hidden")}>
					<ComposeLastingNotices
						// The focus stays in the composer, where no key is a mail shortcut.
						onAction={() => formRef.current?.focus()}
						notices={[
							draftLoad.failure ? { message: draftLoad.failure, retry: draftLoad.retry } : null,
							doubt,
							...unsavedNotices,
							textOnlyQuote.notice,
						]}
					/>
					{/* Scrolls on its own in a short window, so the editor and Send stay on screen (glass-compose.css). */}
					<div data-compose-fields="" className="contents">
						{/* An inline reply shows only its recipients and body, as Zero's; From and Subject stay in the form. */}
						<ComposeFromRow
							id={`${mode}-from`}
							hidden={mode === "inline"}
							value={selectedMailbox && selectedFrom ? `${selectedMailbox.id}|${selectedFrom}` : ""}
							disabled={loadingDraft}
							options={senderOptions}
							isOtherMailbox={isOtherMailbox}
							onSelect={selectSender}
						/>
						<ComposeRecipients
							mode={mode}
							to={{ value: to, onChange: setTo }}
							cc={{ value: cc, onChange: setCc, shown: showCc, show: () => setShowCc(true) }}
							bcc={{ value: bcc, onChange: setBcc, shown: showBcc, show: () => setShowBcc(true) }}
							disabled={loadingDraft}
							autoFocusTo={!draftIdToLoad && !closedMessage}
							problem={problem}
							onEdited={() => setProblem(null)}
						/>
						<div
							data-compose-field=""
							className={cn("border-b border-neutral-100 px-4 py-1", mode === "inline" && "hidden")}
						>
							<SubjectField id={`${mode}-subject`} value={subject} onChange={setSubject} disabled={loadingDraft} />
						</div>
					</div>
					<Label htmlFor={`${mode}-text`} className="sr-only">
						{t("Body")}
					</Label>
					<RichTextEditor
						id={`${mode}-text`}
						value={html}
						onChange={setHtml}
						quotedHtml={quotedHtml}
						disabled={loadingDraft}
						placeholder={t("Write your message")}
						footerContent={attachmentContent}
						pictures={pictures.editor}
						toolbarStart={
							<>
								<ComposeSendButtons
									loading={loading}
									disabled={loading || loadingDraft || !fromAddr}
									reviews={agentRevision !== null || sendingSettings.previewEnabled}
									value={scheduledAt}
									onChange={setScheduledAt}
									onInvalidChange={setScheduleInvalid}
									mailboxId={selectedMailbox?.id}
									from={fromAddr}
									applyContent={({ subject: contentSubject, html: contentHtml }) => {
										setSubject((current) => (current.trim() ? current : contentSubject));
										setHtml((current) => (hasMeaningfulHtml(current) ? `${current}${contentHtml}` : contentHtml));
									}}
								/>
								<ComposeAttachButton
									inputRef={attachmentInput}
									buttonRef={attachButton}
									policy={attachmentPolicy}
									busy={loading || loadingDraft}
									onFiles={addAttachments}
								/>
							</>
						}
						toolbarEnd={
							<ComposeToolbarEnd
								busy={loading || loadingDraft}
								deleting={deletingDraft}
								kite={{
									editorId: `${mode}-text`,
									mailboxId: selectedMailbox?.id,
									composer: kiteComposer,
									disabled: loadingDraft,
								}}
								onDelete={() => void deleteDraftAndClose()}
							/>
						}
					/>
					<ComposeUndoHint seconds={sendingSettings.undoSeconds} scheduled={!!scheduledAt} />
				</div>
			</form>
		</>
	);
}
