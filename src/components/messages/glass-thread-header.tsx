"use client";

import { GlassSwatch } from "@/components/glass/kit/glass-tag";
import { getMailboxAddress, getMailboxName } from "@/components/mailbox-selector-utils";
import { useT } from "@/lib/i18n/use-t";
import { useMailboxLabelColor } from "./use-label-colors";
import { useMessageAccess } from "./use-message-access";

/** The top of the glass reader: the subject, then which mailbox the conversation is in and, past one, how long it is. */
export function GlassThreadHeader({
	subject,
	count,
	mailboxId,
}: {
	subject: string;
	count: number;
	mailboxId: string | null;
}) {
	const t = useT();
	const { mailboxOf } = useMessageAccess();
	const colorOf = useMailboxLabelColor();
	const mailbox = mailboxOf(mailboxId);
	const color = mailbox ? colorOf(mailbox.id).value : null;
	return (
		<header className="glass-thread-head">
			<h1 dir="auto" className="glass-thread-subject reading-font">
				{subject}
			</h1>
			<p className="glass-thread-meta">
				{mailbox && color && (
					<span className="glass-thread-box" data-testid="reader-mailbox" title={getMailboxAddress(mailbox)}>
						<GlassSwatch color={color} />
						<span className="sr-only">{t("Mailbox:")} </span>
						<bdi>{getMailboxName(mailbox)}</bdi>
					</span>
				)}
				{count > 1 && <span>{t("{count, plural, one {# message} other {# messages}}", { count })}</span>}
			</p>
		</header>
	);
}
