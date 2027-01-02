import toast from "react-hot-toast";
import type { Message } from "@/hooks/types";
import { authFetch } from "@/lib/auth/client";
import { untilSameAccount } from "@/lib/auth/tab-account";
import { t } from "@/lib/i18n/translator";

type Bodies = { bodyText?: string | null; bodyHtml?: string | null };

/** A message asked for again to quote it: `away` while its HTML cannot be read, `gone` when it is no longer there. */
export type OriginalMessage = { state: "whole"; message: Message } | { state: "away" } | { state: "gone" };

/** A storage can hang instead of failing: after this long the HTML counts as one that cannot be read. */
const ORIGINAL_MESSAGE_LIMIT_MS = 10_000;

export async function fetchOriginalMessage(messageId: string): Promise<OriginalMessage> {
	// The limit starts when the request can go out: a tab whose account is away waits for it, as every read does.
	await untilSameAccount();
	const late = new AbortController();
	const limit = setTimeout(() => late.abort(), ORIGINAL_MESSAGE_LIMIT_MS);
	try {
		const response = await authFetch(`/api/messages/${encodeURIComponent(messageId)}`, {
			cache: "no-store",
			signal: late.signal,
		});
		if ([403, 404, 410].includes(response.status)) return { state: "gone" };
		const { message } = (await response.json()) as { message?: Message };
		if (!response.ok || !message || message.htmlBodyMissing === "unavailable") return { state: "away" };
		return message.htmlBodyMissing ? { state: "gone" } : { state: "whole", message };
	} catch {
		return { state: "away" };
	} finally {
		clearTimeout(limit);
	}
}

export function sayFormattingIsGone() {
	toast.error(t("The formatting of the original message is no longer stored, so only its text is quoted."));
}

/**
 * The bodies to quote `original` with. The reader may have opened it while the mail storage was away and hold its text
 * alone; it is then asked for once more. `textOnly` says that the HTML still cannot be read, and may be later.
 */
export async function bodiesToQuote(
	original: Pick<Message, "id" | "htmlBodyMissing"> | null | undefined,
	held: Bodies,
): Promise<Bodies & { textOnly: boolean }> {
	if (!original?.htmlBodyMissing) return { ...held, textOnly: false };
	const found = original.htmlBodyMissing === "gone" ? null : await fetchOriginalMessage(original.id);
	if (found?.state === "whole")
		return { bodyText: found.message.textBody, bodyHtml: found.message.htmlBody, textOnly: false };
	if (found?.state === "away") return { ...held, textOnly: true };
	sayFormattingIsGone();
	return { ...held, textOnly: false };
}
