import type { ComponentType, ReactNode } from "react";

/**
 * `danger` is the one red accent of the reader (phishing, or a sender posing as someone else), `caution` an amber
 * one, `neutral` the quiet one.
 */
export type ReaderNoticeTone = "danger" | "caution" | "neutral";

export type ReaderNoticeKind = "phishing" | "sender" | "screener" | "mailing-list" | "snoozed";

/** One thing the reader has to say about the open message. The notice shows the first and folds the rest. */
export type ReaderNoticeItem = {
	kind: ReaderNoticeKind;
	tone: ReaderNoticeTone;
	icon: ComponentType<{ className?: string; "aria-hidden"?: "true" }>;
	/** The bold words the notice begins with. */
	term: string;
	/** What the toggle calls it when it is folded under a more serious one ("mailing list"). */
	name: string;
	/** The sentence after the term. */
	text?: ReactNode;
	/** Most serious first: the first shows, the others fold (and are read out either way). */
	reasons?: string[];
	/** Marks the reasons list, for styling and tests. */
	reasonsAttribute?: "data-phishing-reasons";
	/** More that only shows unfolded. */
	note?: ReactNode;
	actions?: ReactNode;
	/** A "⋯" menu beside the actions. */
	menu?: ReactNode;
	/** The accessible role and name, and the markers, of the item. A folded item loses its live role. */
	attributes: {
		role?: "alert" | "status" | "region";
		"aria-label"?: string;
		"data-testid"?: string;
		"data-sender-auth-warning"?: boolean;
		"data-suggestion-block"?: "phishing";
		"data-suggestion-id"?: string;
	};
};
