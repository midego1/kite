"use client";

import { AlertTriangle } from "lucide-react";
import type { Translate } from "@/lib/i18n/i18n-types";
import type { ReaderNoticeItem } from "./reader-notice-types";
import type { SenderAuthConcern, SenderAuthWarning } from "./sender-auth-warning-types";

const DANGER_CONCERNS: ReadonlySet<SenderAuthConcern> = new Set(["dmarc_failed", "display_name_spoof"]);

function concernText(t: Translate, concern: SenderAuthConcern, spoofedContact: string | true | null): string {
	switch (concern) {
		case "dmarc_failed":
			return t("This message failed DMARC, the check that ties it to the sender's domain.");
		case "display_name_spoof":
			// A delegate without full access never sees the owner's contact address, only that it matched one.
			return typeof spoofedContact === "string"
				? t("The sender's name matches a contact you know ({contact}), but this address is different.", {
						contact: spoofedContact,
					})
				: t("The sender's name matches a contact of this mailbox, but this address is different.");
		case "spf_failed":
			return t("This message failed SPF, the check that confirms the sending server for this domain.");
		case "dkim_failed":
			return t("This message failed DKIM, the signature that proves it wasn't changed on its way here.");
		case "dkim_unaligned":
			return t("This message has a valid signature, but not one issued for the sender's own domain.");
		case "reply_to_mismatch":
			return t("Replies to this message would go to a different domain than it was sent from.");
	}
}

/**
 * The reader's notice item for a message whose stored authentication signals (or display-name match) have
 * something to flag — nothing is re-checked here, `warning` is read straight from the message.
 * `null` for every clean message, including one from a known contact.
 */
export function senderAuthNotice(t: Translate, warning: SenderAuthWarning | null): ReaderNoticeItem | null {
	if (!warning) return null;
	return {
		kind: "sender",
		// Pretending to be a contact, or failing the sender's own domain check, is danger even without a phishing
		// warning (which needs automatic reading); the softer concerns stay a caution.
		tone: warning.concerns.some((concern) => DANGER_CONCERNS.has(concern)) ? "danger" : "caution",
		icon: AlertTriangle,
		term: t("This sender couldn't be fully verified"),
		name: t("unverified sender"),
		reasons: warning.concerns.map((concern) => concernText(t, concern, warning.spoofedContact)),
		attributes: { role: "status", "data-sender-auth-warning": true },
	};
}
