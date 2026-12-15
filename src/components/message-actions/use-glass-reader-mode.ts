"use client";

import { useCompose } from "@/components/compose/compose-context";
import { useGlassInbox } from "@/components/glass/use-glass-inbox";
import type { useMessageReply } from "./use-message-reply";
import { useReaderClose } from "./use-reader-close";

/** What the glass reader does differently with the keys and the Reply actions; classic gets them unchanged. */
export function useGlassReaderMode({
	messageId,
	status,
	listHref,
	replyActions,
}: {
	messageId: string;
	status: string;
	/** The list beside or behind the reader; none outside a folder. */
	listHref: string | null | undefined;
	replyActions: ReturnType<typeof useMessageReply>;
}) {
	const glass = useGlassInbox();
	const { openDraftComposer } = useCompose();
	const close = useReaderClose(glass ? (listHref ?? null) : null);
	// A draft is continued, never answered: `r` opens it in the composer, and there is nobody to "Reply all".
	const draft = glass && status === "draft";
	const editDraft = () => openDraftComposer(messageId);
	return {
		glass,
		editDraft,
		draft,
		close,
		canReplyAll: replyActions.canReplyAll && !draft,
		handleReply: draft ? editDraft : replyActions.reply,
	};
}
