"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import { CalendarClock, CircleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { authFetch } from "@/lib/auth/client";
import type { Message } from "@/hooks/types";
import type { SendState } from "@/lib/messages/send-state-utils";
import { formatSendTime, getMessageSendLabel, getSendBannerActions } from "./send-state-utils";
import { useT } from "@/lib/i18n/use-t";
import { t } from "@/lib/i18n/translator";

/** Takes the queued or failed message back into the author's Drafts; null when the server refused. */
async function takeBackSend(messageId: string): Promise<string | null> {
	const response = await authFetch("/api/send/undo", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ messageId }),
	});
	const data = (await response.json().catch(() => ({}))) as { draftId?: string; error?: string };
	if (!response.ok || !data.draftId) {
		toast.error(data.error ?? t("Could not cancel the send"));
		return null;
	}
	window.dispatchEvent(new Event("kite:messages-changed"));
	return data.draftId;
}

/** A send that broke off, or one so old that Kite cannot say any more what became of it. */
function stuckText(state: SendState, label: string): string {
	return state.outcomeUnknown
		? t("Kite no longer knows whether this message was sent. Check with the recipient before sending it again.")
		: `${label}. It may or may not have been delivered. Move it to Drafts to edit it, and check with the recipient before sending it again.`;
}

/**
 * Reader banner for a message that is still waiting to go out or failed to: when it goes out and, for its author,
 * Cancel send (back into Drafts, private again) and Edit (the same, opened in the composer).
 */
export function SendStateBanner({ message }: { message: Pick<Message, "id" | "sendState" | "createdAt"> }) {
	const t = useT();
	const router = useRouter();
	const [pending, setPending] = useState(false);
	const state = message.sendState;
	const label = getMessageSendLabel(message);
	if (!state || !label) return null;
	const failed = state.status === "failed";
	const stuck = label.kind === "stuck";
	// Cancel send and Edit only while delivery has not started; a failed or stalled send is taken back instead.
	const actions = getSendBannerActions(state);
	const canCancel = actions === "cancel";

	async function takeBack(openDraft: boolean) {
		setPending(true);
		const draftId = await takeBackSend(message.id);
		setPending(false);
		if (!draftId) return;
		if (openDraft) {
			router.push(`/drafts/${draftId}`);
			return;
		}
		toast.success(canCancel ? t("Send cancelled. The message is back in Drafts.") : t("Moved to Drafts"));
		router.push("/sent");
	}

	const alarming = failed || stuck;
	const Icon = alarming ? CircleAlert : CalendarClock;
	let text: string;
	if (failed)
		text = state.error
			? t("This message was not sent: {error}", { error: state.error })
			: t("This message was not sent.");
	else if (stuck) text = stuckText(state, label.text);
	else if (label.kind === "sending") text = "This message is being sent.";
	else text = `This message is scheduled to be sent on ${formatSendTime(state.scheduledAt!)}.`;
	const regionName = failed
		? t("Send failed")
		: stuck
			? t("Send stuck")
			: label.kind === "sending"
				? t("Sending")
				: t("Scheduled send");

	return (
		<div
			role="region"
			aria-label={regionName}
			className={
				alarming
					? "mb-4 flex flex-wrap items-center gap-3 rounded-2xl border border-red-100 bg-red-50 px-4 py-3 text-sm text-neutral-800"
					: "mb-4 flex flex-wrap items-center gap-3 rounded-2xl border border-blue-100 bg-blue-50 px-4 py-3 text-sm text-neutral-800"
			}
		>
			<Icon
				className={alarming ? "h-4 w-4 shrink-0 text-red-700" : "h-4 w-4 shrink-0 text-blue-700"}
				aria-hidden="true"
			/>
			<p className="min-w-0 flex-1">{text}</p>
			{actions && (
				<div className="flex gap-2">
					{!stuck && (
						<Button type="button" size="sm" disabled={pending} onClick={() => void takeBack(true)}>
							{failed ? t("Edit and resend") : t("Edit")}
						</Button>
					)}
					<Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => void takeBack(false)}>
						{canCancel ? t("Cancel send") : t("Move to Drafts")}
					</Button>
				</div>
			)}
		</div>
	);
}
