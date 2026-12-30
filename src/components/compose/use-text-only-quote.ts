"use client";

import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { fetchOriginalMessage, sayFormattingIsGone } from "@/components/message-actions/original-message";
import { buildForwardHtml, buildReplyQuoteHtml } from "@/components/message-actions/utils";
import type { Message } from "@/hooks/types";
import { t } from "@/lib/i18n/translator";
import type { ComposeToastState } from "./compose-toast";
import { splitStoredDraftHtml } from "./rich-text-utils";
import { readTextOnlyQuote, withoutTextOnlyMark, type TextOnlyQuote } from "./text-only-quote-utils";

/** The quote as it would have been, read back the way a draft's is. */
function wholeQuote({ kind }: TextOnlyQuote, message: Message): string | null {
	const { textBody, htmlBody } = message;
	const html =
		kind === "forward"
			? buildForwardHtml(message, textBody, htmlBody)
			: buildReplyQuoteHtml(message.fromAddr, message.createdAt, textBody, htmlBody);
	return splitStoredDraftHtml(html, null).quoted;
}

/**
 * A reply or a forward made while the mail storage was away quotes only the text of the original. `message` says so until
 * `retry` has put the formatting in its place. Only the quote is replaced: what the person wrote is kept apart from it.
 */
export function useTextOnlyQuote({
	quotedHtml,
	setQuotedHtml,
	withoutRemovedFiles,
	report,
}: {
	quotedHtml: string | null;
	setQuotedHtml: Dispatch<SetStateAction<string | null>>;
	/** Takes the pictures out whose files the person removed from this draft. */
	withoutRemovedFiles: (html: string) => string;
	report: (toast: ComposeToastState) => void;
}) {
	const [asking, setAsking] = useState(false);
	const mark = readTextOnlyQuote(quotedHtml);
	// A file can be removed while the message is on its way, so the answer goes through the filter of that moment.
	const filter = useRef(withoutRemovedFiles);
	useEffect(() => {
		filter.current = withoutRemovedFiles;
	});

	async function retry() {
		if (!mark || asking) return;
		setAsking(true);
		const original = await fetchOriginalMessage(mark.messageId);
		setAsking(false);
		if (original.state === "away")
			return report({ type: "error", message: t("The mail storage still cannot be reached. Try again in a moment.") });
		if (original.state === "gone") sayFormattingIsGone();
		const whole = original.state === "whole" ? wholeQuote(mark, original.message) : null;
		setQuotedHtml((current) => {
			// Sent, deleted or replaced by another draft while the answer was on its way.
			if (!current || readTextOnlyQuote(current)?.messageId !== mark.messageId) return current;
			return whole === null ? withoutTextOnlyMark(current) : filter.current(whole);
		});
	}

	return {
		message: mark
			? t("The mail storage could not be reached, so only the text of the original message is quoted.")
			: null,
		retry: () => void retry(),
	};
}
