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
import type { ReaderNoticeItem } from "./reader-notice-types";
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

/** The glass reader's notice item for snoozed mail; the classic reader has none. */
export function useSnoozedNotice({
	glass,
	message,
}: {
	glass: boolean;
	message: StateMessage;
}): ReaderNoticeItem | null {
	const t = useT();
	const { cannotManage } = useMessageAccess();
	const [pending, setPending] = useState(false);
	// The reader keeps the message it loaded: once woken, the notice goes at once, wherever the message is listed.
	const [woken, setWoken] = useState<string | null>(null);
	const { snoozedUntil } = message;
	if (!glass || message.status === "draft" || !snoozedUntil || !isMessageSnoozed(snoozedUntil)) return null;
	const key = `${message.id}:${snoozedUntil}`;
	if (woken === key) return null;

	async function wake() {
		setPending(true);
		try {
			await unsnoozeMessage(message.id);
			setWoken(key);
		} catch (error) {
			reportListActionError(error);
		} finally {
			setPending(false);
		}
	}

	const date = formatUserDate(snoozedUntil, {
		weekday: "short",
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	});
	return {
		kind: "snoozed",
		tone: "neutral",
		icon: Clock,
		term: t("Snoozed."),
		name: t("snoozed"),
		text: t("Returns to the Inbox on {date}.", { date }),
		actions: cannotManage(message.mailboxId) ? undefined : (
			<button type="button" className="glass-btn" disabled={pending} onClick={() => void wake()}>
				{t("Move to Inbox now")}
			</button>
		),
		attributes: { role: "region", "aria-label": t("Snoozed") },
	};
}

/** The glass reader's own notice for a draft; the classic reader has none. */
export function GlassDraftNotice({ message }: { message: StateMessage }) {
	const glass = useGlassInbox();
	if (!glass || message.status !== "draft") return null;
	return <DraftNotice messageId={message.id} />;
}
