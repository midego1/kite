import { t } from "@/lib/i18n/translator";

/**
 * The composer's side of the bounce and complaint list (`src/lib/email/suppression.ts`): the warning on a recipient
 * chip, and the one question asked when the server refuses a send to a listed address.
 */

/** The code `/api/send` answers (409, nothing sent) for an address on the sender's list. */
const SUPPRESSED_RECIPIENT = "SUPPRESSED_RECIPIENT";

export type SuppressionReason = "bounce" | "complaint";

/** The addresses a refused send named, or null when it was refused for another reason. */
export function suppressedAddresses(
	status: number,
	body: { code?: string; addresses?: unknown } | null,
): string[] | null {
	if (status !== 409 || body?.code !== SUPPRESSED_RECIPIENT || !Array.isArray(body.addresses)) return null;
	const addresses = body.addresses.filter((value): value is string => typeof value === "string");
	return addresses.length ? addresses : null;
}

/**
 * The addresses to send to anyway after another refusal: the ones confirmed before and the ones just listed, each
 * once, so two listed addresses can never take turns refusing the send.
 */
export function withConfirmed(confirmed: readonly string[] | undefined, listed: readonly string[]): string[] {
	return [...new Set([...(confirmed ?? []), ...listed])];
}

/** The question asked once before sending to listed addresses anyway. */
export function suppressedSendConfirmation(addresses: readonly string[]) {
	return {
		title: t("Send to an address that bounced?"),
		description: t(
			"Mail to {addresses} bounced or was reported as spam before. Sending again can hurt how your mail is delivered. Send anyway?",
			{ addresses: addresses.join(", ") },
		),
		confirmLabel: t("Send anyway"),
	};
}

/** The warning said on a chip whose address is on the list, or null. */
export function recipientWarning(reason: SuppressionReason | undefined): string | null {
	if (!reason) return null;
	return reason === "complaint"
		? t("This address reported your mail as spam")
		: t("Mail to this address bounced before");
}
