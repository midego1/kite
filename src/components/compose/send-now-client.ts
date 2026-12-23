import { authFetch, isAccountChanged } from "@/lib/auth/client";
import { t } from "@/lib/i18n/translator";

/**
 * `failed` is set when the provider refused the message: it is no longer held and can only be edited and sent again.
 * Without an error nothing was asked, because another account is signed in now: the notice says so.
 */
export type SendNowOutcome = { ok: true } | { ok: false; error: string | null; failed: boolean };

/**
 * Asks the server to send a message held by the undo window right away. Any refusal (the queue got there first,
 * the account server asked to try later, a failure before the job was claimed) leaves the bar and its Undo in
 * place with the reason, since only a 200 says the message was delivered.
 */
export async function requestSendNow(messageId: string): Promise<SendNowOutcome> {
	try {
		const res = await authFetch(`/api/messages/${encodeURIComponent(messageId)}/send-now`, { method: "POST" });
		if (res.ok) return { ok: true };
		const data = (await res.json().catch(() => ({}))) as { error?: string; failed?: boolean; code?: string };
		if (isAccountChanged(data)) return { ok: false, error: null, failed: false };
		return { ok: false, error: data.error ?? t("Could not send now"), failed: data.failed === true };
	} catch {
		return { ok: false, error: t("Could not send now"), failed: false };
	}
}
