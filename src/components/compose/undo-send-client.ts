import { authFetch, isAccountChanged } from "@/lib/auth/client";
import { untilSameAccount } from "@/lib/auth/tab-account";
import { t } from "@/lib/i18n/translator";
import type { PendingUndoSend } from "./undo-send-types";

/** `gone`: the message can no longer be taken back; without an error its time simply ran out. */
export type UndoSendOutcome = { draftId: string } | { error: string | null; gone: boolean };

/**
 * Takes a held message back as a draft. While another account is signed in the request waits for the message's own
 * account, for as long as the message is held: an Undo pressed after a switch is done as soon as the person is back.
 */
export async function requestUndoSend({ messageId, until }: PendingUndoSend): Promise<UndoSendOutcome> {
	try {
		for (;;) {
			const left = AbortSignal.timeout(Math.max(0, until - Date.now()));
			const waited = await untilSameAccount(left).then(
				() => true,
				() => false,
			);
			// The bar said "Message sent" by then.
			if (!waited) return { error: null, gone: true };
			const response = await authFetch("/api/send/undo", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ messageId }),
			});
			const data = (await response.json()) as { draftId?: string; error?: string; code?: string };
			if (isAccountChanged(data)) continue;
			if (response.ok && data.draftId) return { draftId: data.draftId };
			return {
				error: data.error ?? t("Could not undo send"),
				gone: response.status === 404 || response.status === 409,
			};
		}
	} catch {
		return { error: t("Could not undo send"), gone: false };
	}
}
