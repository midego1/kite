"use client";

import { ShieldAlert } from "lucide-react";
import type { ReaderNoticeItem } from "@/components/messages/reader-notice-types";
import { Button } from "@/components/ui/button";
import { useSuggestionList } from "@/hooks/use-suggestion-list";
import { useT } from "@/lib/i18n/use-t";
import { SuggestionCardMenu } from "./suggestion-card-menu";
import type { CardSuggestion } from "./suggestion-card-types";
import { cardSections, phishingReasonTexts, suggestionCardUrl } from "./suggestion-card-utils";
import { usePhishingActions } from "./use-phishing-actions";

/**
 * The conversation's open phishing warning as the reader's most serious notice item. It reads the same list as
 * Kite's suggestion card, so it makes no request of its own.
 */
export function usePhishingNotice({
	glass,
	message,
}: {
	glass: boolean;
	message: { id: string; mailboxId: string | null; threadId: string | null };
}): ReaderNoticeItem | null {
	const t = useT();
	const { data, reload } = useSuggestionList<{ suggestions?: CardSuggestion[] }>(
		suggestionCardUrl(message.id, message.threadId),
	);
	const suggestion =
		cardSections(data?.suggestions ?? [], message.mailboxId).blocks.find((block) => block.kind === "phishing") ?? null;
	const { busy, markSpam, notPhishing, reportPhishing } = usePhishingActions(suggestion, reload);
	if (!suggestion) return null;
	const button = glass ? "glass-btn" : undefined;
	return {
		kind: "phishing",
		tone: "danger",
		icon: ShieldAlert,
		term: t("This message looks like phishing"),
		name: t("phishing"),
		// The warning is the conversation's: say so when it is not about the message it is shown on.
		text: suggestion.messageId === message.id ? undefined : t("This is about another message in this conversation."),
		reasons: phishingReasonTexts(suggestion),
		reasonsAttribute: "data-phishing-reasons",
		note: (
			<p>
				{suggestion.model
					? t("Read by {model}.", { model: suggestion.model })
					: t("Found by Kite's rules, without a model.")}
			</p>
		),
		// No red buttons: the notice itself is the one danger accent.
		actions: (
			<>
				<Button
					type="button"
					size="sm"
					variant={glass ? "outline" : "default"}
					className={button}
					disabled={busy}
					onClick={() => void markSpam()}
				>
					{busy ? t("Moving…") : t("Mark as spam")}
				</Button>
				<Button
					type="button"
					size="sm"
					variant="outline"
					className={button}
					disabled={busy}
					onClick={() => void reportPhishing()}
				>
					{t("Report phishing")}
				</Button>
				<Button
					type="button"
					size="sm"
					variant="ghost"
					className={button}
					disabled={busy}
					onClick={() => void notPhishing()}
				>
					{t("Not phishing")}
				</Button>
			</>
		),
		menu: <SuggestionCardMenu suggestion={suggestion} onChanged={reload} />,
		attributes: { role: "alert", "data-suggestion-block": "phishing", "data-suggestion-id": suggestion.id },
	};
}
