"use client";

import { GlassTag } from "@/components/glass/kit/glass-tag";
import type { MailboxOption } from "@/components/mailbox-provider";
import { getMailboxAddress, getMailboxName } from "@/components/mailbox-selector-utils";
import { useT } from "@/lib/i18n/use-t";
import { useMailboxLabelColor } from "./use-label-colors";
import { useMessageAccess } from "./use-message-access";

/**
 * Which mailbox a glass row belongs to, in every view: a square swatch in the mailbox's label colour and its short
 * name.
 * The colour is mixed towards black or white so it holds on the glass (the kit's `GlassTag`).
 */
export function GlassMailboxTag({ mailbox, inSheet }: { mailbox: MailboxOption | undefined; inSheet?: boolean }) {
	const t = useT();
	const colorOf = useMailboxLabelColor();
	if (!mailbox) return null;
	const color = colorOf(mailbox.id).value;
	const name = getMailboxName(mailbox);
	const address = getMailboxAddress(mailbox);
	return (
		<GlassTag
			color={color}
			prefix={t("Mailbox:")}
			// The row's own tag keeps the test id to itself while the sheet repeats it.
			data-testid={inSheet ? undefined : "message-mailbox-label"}
			data-label-variant="tag"
			// The row cuts a long name off, so the title has all of it.
			title={name === address ? address : `${name} (${address})`}
			className="glass-row-box"
			nameClassName="glass-row-box-name"
		>
			{name}
		</GlassTag>
	);
}

/** The same tag for a row's ⋯ sheet, where a finger, which has no title to point at, reads a long name in full. */
export function GlassSheetMailboxTag({ mailboxId }: { mailboxId: string | null | undefined }) {
	const { mailboxOf } = useMessageAccess();
	return <GlassMailboxTag mailbox={mailboxOf(mailboxId)} inSheet />;
}
