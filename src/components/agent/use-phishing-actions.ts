"use client";

import { useState } from "react";
import toast from "react-hot-toast";
import { runSingleMessageAction } from "@/components/message-actions/utils";
import { announceMessagesLeftView } from "@/components/messages/left-view-utils";
import { confirmReportPhishing } from "@/components/messages/phishing-report";
import { confirmReportSpam } from "@/components/messages/spam-report";
import { t } from "@/lib/i18n/translator";
import { announceSuggestionChange, runCardAction } from "./suggestion-card-actions";
import type { CardSuggestion } from "./suggestion-card-types";

/** "Mark as spam", "Report phishing" and "Not phishing" of a phishing warning, wherever it is drawn. */
export function usePhishingActions(suggestion: CardSuggestion | null, onChanged: () => void) {
	// Kept per suggestion: the reader reuses this for the next warning, which must not start out busy.
	const [busyId, setBusyId] = useState<string | null>(null);
	const busy = !!suggestion && busyId === suggestion.id;

	/** Trains the filter like a spam report, so it asks first; the toast's Undo takes the training back too. */
	async function markSpam() {
		if (!suggestion || !(await confirmReportSpam(1))) return;
		setBusyId(suggestion.id);
		const done = await runCardAction(suggestion, "mark_spam");
		setBusyId(null);
		if (!done) return;
		// The message is in Spam now, so a reader showing it from its list closes.
		announceMessagesLeftView({ kind: "move", ids: [suggestion.messageId] });
		onChanged();
	}

	/** Dismisses the warning and trusts the sender, so a model's suspicion alone no longer warns; undoable. */
	async function notPhishing() {
		if (!suggestion) return;
		setBusyId(suggestion.id);
		const done = await runCardAction(suggestion, "not_phishing");
		setBusyId(null);
		if (done) onChanged();
	}

	/** No Undo here: the report blocks the sender, and a block cannot be lifted from the app. */
	async function reportPhishing() {
		if (!suggestion || !(await confirmReportPhishing(1))) return;
		setBusyId(suggestion.id);
		try {
			await runSingleMessageAction(suggestion.messageId, "phishing");
			announceSuggestionChange(suggestion);
			onChanged();
		} catch {
			toast.error(t("Kite could not report this message. Try again."));
		} finally {
			setBusyId(null);
		}
	}

	return { busy, markSpam, notPhishing, reportPhishing };
}
