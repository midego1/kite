"use client";

import type { MailboxOption } from "@/components/mailbox-provider";
import { getMailboxAddress, getMailboxName } from "@/components/mailbox-selector-utils";
import { useT } from "@/lib/i18n/use-t";
import { useMailboxLabelColor } from "./use-label-colors";
import { useMessageAccess } from "./use-message-access";

/**
 * Which mailbox a glass row belongs to, in every view: a square swatch in the mailbox's label colour and its short
 * name, which a narrow list keeps for assistive technology and the title only. The colour is mixed towards black or white so it holds on the glass (`.glass-row-swatch`, `glass-list.css`).
 */
export function GlassMailboxTag({ mailbox, inSheet }: { mailbox: MailboxOption | undefined; inSheet?: boolean }) {
	const t = useT();
	const colorOf = useMailboxLabelColor();
	if (!mailbox) return null;
	const color = colorOf(mailbox.id).value;
	const name = getMailboxName(mailbox);
	const address = getMailboxAddress(mailbox);
	return (
		<span
			// The row's own tag keeps the test id to itself while the sheet repeats it.
			data-testid={inSheet ? undefined : "message-mailbox-label"}
			data-label-variant="tag"
			// A narrow list shows the swatch alone, so the title names the mailbox too.
			title={name === address ? address : `${name} (${address})`}
			className="glass-row-box"
		>
			<span
				aria-hidden="true"
				data-label-dot={color}
				className="glass-row-swatch"
				style={{ "--label": color } as React.CSSProperties}
			/>
			<span className="glass-row-box-name truncate">
				<span className="sr-only">{t("Mailbox:")} </span>
				{name}
			</span>
		</span>
	);
}

/** The same tag for a row's ⋯ sheet, which a finger opens to read the name a narrow list leaves out. */
export function GlassSheetMailboxTag({ mailboxId }: { mailboxId: string | null | undefined }) {
	const { mailboxOf } = useMessageAccess();
	return <GlassMailboxTag mailbox={mailboxOf(mailboxId)} inSheet />;
}
