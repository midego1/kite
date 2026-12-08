"use client";

import { useState } from "react";
import { Clock, FileText } from "lucide-react";
import { useCompose } from "@/components/compose/compose-context";
import { useGlassInbox } from "@/components/glass/use-glass-inbox";
import type { Message } from "@/hooks/types";
import { useT } from "@/lib/i18n/use-t";
import { formatUserDate } from "@/lib/time/utils";
import { GlassNotice } from "@/components/glass/kit/glass-notice";
import { reportListActionError } from "./list-action-toast";
import { isMessageSnoozed, unsnoozeMessage } from "./message-list-row-actions-utils";
import { useMessageAccess } from "./use-message-access";

type StateMessage = Pick<Message, "id" | "mailboxId" | "status" | "snoozedUntil">;

function DraftNotice({ messageId }: { messageId: string }) {
	const t = useT();
	const { openDraftComposer } = useCompose();
	return (
		<GlassNotice
			icon={FileText}
			term={t("Draft.")}
			role="region"
			aria-label={t("Draft")}
			actions={
				<button type="button" className="glass-btn" onClick={() => openDraftComposer(messageId)}>
					{t("Continue writing")}
				</button>
			}
		>
			{t("Not sent yet.")}
		</GlassNotice>
	);
}

function SnoozedNotice({ message }: { message: StateMessage & { snoozedUntil: string } }) {
	const t = useT();
	const { cannotManage } = useMessageAccess();
	const [pending, setPending] = useState(false);
	// The reader keeps the message it loaded: once woken, the notice goes at once, wherever the message is listed.
	const [woken, setWoken] = useState(false);
	if (woken) return null;

	async function wake() {
		setPending(true);
		try {
			await unsnoozeMessage(message.id);
			setWoken(true);
		} catch (error) {
			reportListActionError(error);
		} finally {
			setPending(false);
		}
	}

	const date = formatUserDate(message.snoozedUntil, {
		weekday: "short",
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	});
	return (
		<GlassNotice
			icon={Clock}
			term={t("Snoozed.")}
			role="region"
			aria-label={t("Snoozed")}
			actions={
				!cannotManage(message.mailboxId) && (
					<button type="button" className="glass-btn" disabled={pending} onClick={() => void wake()}>
						{t("Move to Inbox now")}
					</button>
				)
			}
		>
			{t("Returns to the Inbox on {date}.", { date })}
		</GlassNotice>
	);
}

/** The glass reader's own notices for a draft and for snoozed mail; the classic reader has neither. */
export function GlassStateNotices({ message }: { message: StateMessage }) {
	const glass = useGlassInbox();
	if (!glass) return null;
	if (message.status === "draft") return <DraftNotice messageId={message.id} />;
	const { snoozedUntil } = message;
	if (!snoozedUntil || !isMessageSnoozed(snoozedUntil)) return null;
	return <SnoozedNotice key={`${message.id}:${snoozedUntil}`} message={{ ...message, snoozedUntil }} />;
}
