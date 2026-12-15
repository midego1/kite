"use client";

import dynamic from "next/dynamic";
import { useSuggestionList } from "@/hooks/use-suggestion-list";
import type { CardSuggestion, SuggestionCardProps } from "./suggestion-card-types";
import { answeredInviteUrl, cardSections, hasCardContent, suggestionCardUrl } from "./suggestion-card-utils";
import { usePhishingToast } from "./use-phishing-toast";

const SuggestionCardBody = dynamic(
	// Inline so the server build drops the chunk; see agent-panel-lazy.tsx.
	() =>
		(typeof window === "undefined" ? new Promise<never>(() => {}) : import("./suggestion-card-body")).then(
			(module) => module.SuggestionCardBody,
		),
	{
		ssr: false,
	},
);

/**
 * Kite's suggestions for the open conversation, shown once, under the open message's header. The list only covers
 * mailboxes where the user has full access, so everyone else gets nothing rather than a 404.
 */
export function SuggestionCard({ mailboxId, messageId, threadId, hideSummary = false }: SuggestionCardProps) {
	const { data, reload } = useSuggestionList<{ suggestions?: CardSuggestion[] }>(
		suggestionCardUrl(messageId, threadId),
	);
	const { data: answered, reload: reloadAnswered } = useSuggestionList<{ suggestions?: CardSuggestion[] }>(
		answeredInviteUrl(messageId, threadId),
	);
	usePhishingToast(data?.suggestions ?? null, messageId);
	const all = cardSections(data?.suggestions ?? [], mailboxId, answered?.suggestions ?? []);
	// The reader never shows two summaries: the suggestion itself stays, so For you still lists it. A phishing warning
	// is never in this card: it is the reader's notice (use-phishing-notice.tsx).
	const sections = {
		...all,
		summary: hideSummary ? null : all.summary,
		blocks: all.blocks.filter((block) => block.kind !== "phishing"),
	};
	if (!hasCardContent(sections)) return null;
	const changed = () => {
		reload();
		reloadAnswered();
	};
	return <SuggestionCardBody sections={sections} onChanged={changed} />;
}
