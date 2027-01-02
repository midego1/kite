"use client";

import { useCallback, useMemo, useState } from "react";
import { useCompose, type InlineDraftKind } from "@/components/compose/compose-context";
import { requestConfirmation } from "@/components/ui/confirm-dialog-utils";
import { openReplyWhenMade } from "@/components/compose/late-reply";
import { useInlineComposerHost } from "@/components/compose/inline-composer-host";
import { reportReadOnlyAnswer } from "@/components/messages/list-action-toast";
import { useMessageAccess } from "@/components/messages/use-message-access";
import { useIsMobile } from "@/components/sidebar-mobile-utils";
import type { MessageActionsProps, ReplyMode } from "./types";
import {
	createForwardDraft,
	createReplyDraft,
	getReplyRecipients,
	getReplyThreading,
	hasAdditionalRecipients,
} from "./utils";
import { useT } from "@/lib/i18n/use-t";

export type MessageReplyInput = Pick<
	MessageActionsProps,
	| "mailboxId"
	| "senderAddress"
	| "direction"
	| "subject"
	| "bodyText"
	| "bodyHtml"
	| "ownAddress"
	| "ownAddresses"
	| "message"
	| "messageMeta"
>;

/**
 * Reply, reply all and forward for one message: each creates a draft and opens it in the composer. Shared by
 * the reader toolbar, its keyboard shortcuts and the quick-reply box under the message. Mail in a mailbox the
 * user may only read is never answered or forwarded (its mailbox cannot send for them; the server refuses the
 * draft too): `cannotAnswer` lets the buttons say so, and the actions show a notice instead.
 */
export function useMessageReply({
	mailboxId,
	senderAddress,
	direction,
	subject,
	bodyText,
	bodyHtml,
	ownAddress,
	ownAddresses = [],
	message,
	messageMeta,
}: MessageReplyInput) {
	const t = useT();
	const { openDraftComposer, open, placement, collapsed } = useCompose();
	// In a reader on a wider screen replies open docked under the message; phones keep the full-screen composer.
	const inlineHost = useInlineComposerHost();
	const isMobile = useIsMobile();
	const inlineFor = inlineHost && !isMobile ? inlineHost.messageId : null;
	const [pending, setPending] = useState<ReplyMode | "forward" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const cannotAnswer = !useMessageAccess().canSend(mailboxId);
	const replyable = useMemo(
		() =>
			message ?? {
				direction,
				fromAddr: senderAddress,
				toAddr: "",
				ccAddr: null,
				providerMessageId: null,
				references: null,
				threadId: null,
			},
		[message, direction, senderAddress],
	);
	const canReplyAll = hasAdditionalRecipients(replyable, ownAddresses);
	const sentAt = messageMeta?.createdAt;

	const source = messageMeta?.id ?? null;
	/** The draft of this kind for this message that was collapsed in this reader, if any. */
	const resumable = useCallback(
		(kind: InlineDraftKind) =>
			inlineFor && collapsed?.messageId === inlineFor && collapsed.source === source && collapsed.kind === kind
				? collapsed.draftId
				: null,
		[inlineFor, collapsed, source],
	);
	/** Docking a reply closes an open floating composer; its draft stays in Drafts, but ask first. */
	const mayReplaceComposer = useCallback(
		() =>
			!inlineFor || !open || placement !== "popup"
				? Promise.resolve(true)
				: requestConfirmation({
						title: t("Close the open message?"),
						description: t("The message you are writing is saved in Drafts."),
						confirmLabel: t("Close and reply"),
					}),
		[inlineFor, open, placement, t],
	);

	const reply = useCallback(
		async (mode: ReplyMode) => {
			if (cannotAnswer) return reportReadOnlyAnswer();
			const resume = resumable(mode);
			if (!(await mayReplaceComposer())) return;
			if (resume) {
				openDraftComposer(resume, { inlineFor, kind: mode, source });
				return;
			}
			setPending(mode);
			setError(null);
			try {
				const create = () =>
					createReplyDraft({
						original: messageMeta,
						mailboxId,
						senderAddress,
						ownAddress,
						subject,
						bodyText,
						bodyHtml,
						sentAt,
						recipients: getReplyRecipients(replyable, ownAddresses, mode),
						threading: getReplyThreading(replyable),
					});
				await openReplyWhenMade(create, (draftId, late) =>
					openDraftComposer(draftId, { inlineFor, kind: mode, source }, late),
				);
			} catch (replyError) {
				setError(replyError instanceof Error ? replyError.message : t("Could not start reply"));
			} finally {
				setPending(null);
			}
		},
		[
			t,
			cannotAnswer,
			mailboxId,
			senderAddress,
			ownAddress,
			subject,
			bodyText,
			bodyHtml,
			sentAt,
			replyable,
			messageMeta,
			ownAddresses,
			openDraftComposer,
			inlineFor,
			source,
			resumable,
			mayReplaceComposer,
		],
	);

	const canForward = !!message && !!messageMeta;
	const forward = useCallback(async () => {
		if (!message || !messageMeta) return;
		if (cannotAnswer) return reportReadOnlyAnswer();
		const resume = resumable("forward");
		if (!(await mayReplaceComposer())) return;
		if (resume) {
			openDraftComposer(resume, { inlineFor, kind: "forward", source });
			return;
		}
		setPending("forward");
		setError(null);
		try {
			const create = () =>
				createForwardDraft({
					mailboxId,
					ownAddress,
					message: { ...message, ...messageMeta },
					bodyText,
					bodyHtml,
				});
			await openReplyWhenMade(create, (draftId, late) =>
				openDraftComposer(draftId, { inlineFor, kind: "forward", source }, late),
			);
		} catch (forwardError) {
			setError(forwardError instanceof Error ? forwardError.message : t("Could not start forward"));
		} finally {
			setPending(null);
		}
	}, [
		t,
		cannotAnswer,
		message,
		messageMeta,
		mailboxId,
		ownAddress,
		bodyText,
		bodyHtml,
		openDraftComposer,
		inlineFor,
		source,
		resumable,
		mayReplaceComposer,
	]);

	return { reply, forward, canReplyAll, canForward, cannotAnswer, pending, error };
}
