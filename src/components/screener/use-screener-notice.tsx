"use client";

import { useEffect, useState } from "react";
import { UserCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { MailboxOption } from "@/components/mailbox-provider";
import type { ReaderNoticeItem } from "@/components/messages/reader-notice-types";
import { useT } from "@/lib/i18n/use-t";
import type { ScreenerDecision, ScreenerMessageStatus } from "@/lib/screener/screener-types";
import { SCREENING_STATUS } from "@/lib/screener/screener-utils";
import { decideScreenerSender, fetchScreenerMessageStatus } from "./screener-api";

/** The reader's notice item for a message whose sender waits for a Screener decision. */
export function useScreenerNotice({
	glass,
	message,
	mailbox,
}: {
	glass: boolean;
	message: { id: string; direction: string; status: string };
	mailbox: MailboxOption | null | undefined;
}): ReaderNoticeItem | null {
	const t = useT();
	const messageId = message.id;
	const [status, setStatus] = useState<{ messageId: string; value: ScreenerMessageStatus | null } | null>(null);
	const [pending, setPending] = useState(false);
	// Mailboxes without the Screener have nothing to look up, so the reader makes no extra request for them.
	const eligible =
		message.direction === "inbound" && (message.status === SCREENING_STATUS || mailbox?.screener?.enabled === true);

	useEffect(() => {
		if (!eligible) return;
		let cancelled = false;
		void fetchScreenerMessageStatus(messageId)
			.catch(() => null)
			.then((value) => {
				if (!cancelled) setStatus({ messageId, value });
			});
		return () => {
			cancelled = true;
		};
	}, [messageId, eligible]);

	const current = status?.messageId === messageId ? status.value : null;
	if (!current?.pending || !current.address || !current.mailboxId) return null;
	const { address, mailboxId } = current;

	async function decide(decision: ScreenerDecision) {
		setPending(true);
		const changed = await decideScreenerSender(mailboxId, address, decision);
		setPending(false);
		if (changed) setStatus({ messageId, value: { ...current!, pending: false } });
	}

	return {
		kind: "screener",
		tone: "neutral",
		icon: UserCheck,
		term: t("New sender."),
		name: t("new sender"),
		text: (
			<>
				{/* The isolates keep a right-to-left address from reordering the sentence around it. */}
				{t("{address} has not written to this mailbox before.", { address: `⁨${address}⁩` })}{" "}
				{current.canManage
					? t("Approve them to let their mail into the Inbox, or deny them to block it.")
					: t("Someone with full access to this mailbox can approve or deny them.")}
			</>
		),
		actions: current.canManage ? (
			<>
				<Button
					type="button"
					size="sm"
					variant={glass ? "outline" : "default"}
					className={glass ? "glass-btn" : undefined}
					disabled={pending}
					onClick={() => void decide("approved")}
				>
					{t("Approve")}
				</Button>
				<Button
					type="button"
					size="sm"
					variant="outline"
					className={glass ? "glass-btn" : undefined}
					disabled={pending}
					onClick={() => void decide("denied")}
				>
					{t("Deny")}
				</Button>
			</>
		) : undefined,
		attributes: { role: "region", "aria-label": t("New sender") },
	};
}
