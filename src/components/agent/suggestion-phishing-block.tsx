"use client";

import type { ReactNode } from "react";
import { ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { CardSuggestion } from "./suggestion-card-types";
import { phishingReasonTexts } from "./suggestion-card-utils";
import { usePhishingActions } from "./use-phishing-actions";

/** The red phishing warning of the For you preview (the reader has its own notice): its reasons in plain words, "Mark as spam", "Report phishing" and "Not phishing". */
export function PhishingBlock({
	suggestion,
	menu,
	why,
	onChanged,
}: {
	suggestion: CardSuggestion;
	menu: ReactNode;
	why: ReactNode;
	onChanged: () => void;
}) {
	const { busy, markSpam, notPhishing, reportPhishing } = usePhishingActions(suggestion, onChanged);
	const reasons = phishingReasonTexts(suggestion);

	return (
		<div
			data-suggestion-block="phishing"
			data-suggestion-id={suggestion.id}
			role="alert"
			className="mt-3 rounded-xl border border-red-300 bg-red-50 px-4 py-3 text-red-900 first:mt-0"
		>
			<div className="flex items-start justify-between gap-2">
				<p className="flex items-center gap-2 font-medium">
					<ShieldAlert aria-hidden className="h-4 w-4 shrink-0 text-red-600" />
					{suggestion.title}
				</p>
				{menu}
			</div>
			{reasons.length > 0 && (
				<ul data-phishing-reasons className="mt-2 list-disc space-y-1 ps-6 text-sm text-red-800">
					{reasons.map((reason) => (
						<li key={reason}>{reason}</li>
					))}
				</ul>
			)}
			<div className="mt-3 flex flex-wrap gap-2">
				<Button size="sm" variant="destructive" disabled={busy} onClick={() => void markSpam()}>
					{busy ? "Moving…" : "Mark as spam"}
				</Button>
				<Button
					size="sm"
					variant="outline"
					className="border-red-300 text-red-700 hover:bg-red-100"
					disabled={busy}
					onClick={() => void reportPhishing()}
				>
					Report phishing
				</Button>
				<Button
					size="sm"
					variant="ghost"
					className="text-red-800 hover:bg-red-100"
					disabled={busy}
					onClick={() => void notPhishing()}
				>
					Not phishing
				</Button>
			</div>
			{why}
		</div>
	);
}
