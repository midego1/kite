import { isPastScheduledSend } from "@/lib/email/undo-send-utils";
import { t } from "@/lib/i18n/translator";
import { isValidRecipient } from "./recipient-utils";
import { hasMeaningfulHtml } from "./rich-text-utils";
import type { ComposeProblem } from "./compose-validation-types";

type Outgoing = {
	to: string[];
	cc: string[];
	bcc: string[];
	html: string;
	quotedHtml: string | null;
	scheduleInvalid: boolean;
	scheduledAt: Date | null;
};

function recipientProblem({ to, cc, bcc }: Outgoing): ComposeProblem | null {
	if (to.length === 0) return { field: "to", message: t("Add at least one recipient") };
	for (const [field, entries] of [
		["to", to],
		["cc", cc],
		["bcc", bcc],
	] as const) {
		const invalid = entries.find((entry) => !isValidRecipient(entry));
		if (invalid) return { field, message: t('"{invalid}" is not a valid email address', { invalid }) };
	}
	return null;
}

/** What keeps a message from going out, checked before anything is saved or sent; null when it can go. */
export function composeProblem(outgoing: Outgoing): ComposeProblem | null {
	const recipients = recipientProblem(outgoing);
	if (recipients) return recipients;
	if (!hasMeaningfulHtml(outgoing.html) && !outgoing.quotedHtml)
		return { field: null, message: t("Write a message before sending") };
	if (outgoing.scheduleInvalid || isPastScheduledSend(outgoing.scheduledAt))
		return { field: null, message: t("That send time has already passed. Pick a later time."), closePreview: true };
	return null;
}
