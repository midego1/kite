"use client";

import { usePhishingNotice } from "@/components/agent/use-phishing-notice";
import { useGlassInbox } from "@/components/glass/use-glass-inbox";
import type { MailboxOption } from "@/components/mailbox-provider";
import { useScreenerNotice } from "@/components/screener/use-screener-notice";
import type { Message } from "@/hooks/types";
import type { MailingListInfo } from "@/lib/email/mailing-list-types";
import { useT } from "@/lib/i18n/use-t";
import { useSnoozedNotice } from "./glass-state-notices";
import { useMailingListNotice } from "./mailing-list-notice";
import { ReaderNotice } from "./reader-notice";
import type { ReaderNoticeItem } from "./reader-notice-types";
import { senderAuthNotice } from "./sender-auth-warning";
import type { SenderAuthWarning } from "./sender-auth-warning-types";

/** The open message's one notice, most serious first: phishing, the sender, the Screener, the list, snoozed. */
export function ReaderNotices({
	message,
	mailbox,
	mailingList,
	unsubscribeUrl,
	senderWarning,
}: {
	message: Message;
	mailbox: MailboxOption | null | undefined;
	mailingList: MailingListInfo | null | undefined;
	unsubscribeUrl: string | null | undefined;
	senderWarning: SenderAuthWarning | null;
}) {
	const t = useT();
	const glass = useGlassInbox();
	const phishing = usePhishingNotice({ glass, message });
	const screener = useScreenerNotice({ glass, message, mailbox });
	const list = useMailingListNotice({ glass, message, mailingList, unsubscribeUrl });
	const snoozed = useSnoozedNotice({ glass, message });
	const items = [phishing, senderAuthNotice(t, senderWarning), screener, list, snoozed].filter(
		(item): item is ReaderNoticeItem => item !== null,
	);
	return <ReaderNotice glass={glass} items={items} />;
}
