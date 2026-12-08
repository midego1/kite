"use client";

import { getMailboxAddress } from "@/components/mailbox-selector-utils";
import { useT } from "@/lib/i18n/use-t";
import { useMailboxLabelColor } from "./use-label-colors";
import { useMessageAccess } from "./use-message-access";

/** The top of the glass reader: the subject, then which mailbox the conversation is in and how long it is. */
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
					<span className="glass-thread-box" data-testid="reader-mailbox">
						<span
							aria-hidden="true"
							data-label-dot={color}
							className="glass-row-swatch"
							style={{ "--label": color } as React.CSSProperties}
						/>
						<span className="sr-only">{t("Mailbox:")} </span>
						<bdi>{getMailboxAddress(mailbox)}</bdi>
					</span>
				)}
				<span>{t("{count, plural, one {# message} other {# messages}}", { count })}</span>
			</p>
		</header>
	);
}
