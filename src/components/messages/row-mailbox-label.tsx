import { GlassMailboxTag } from "./glass-mailbox-tag";
import { MessageMailboxLabel } from "./message-mailbox-label";
import type { MessageListLabels } from "./reading-layout-types";
import type { useMessageAccess } from "./use-message-access";

/**
 * The mailbox a list row names, or null for none, so the row keeps no room for it. The glass rows name theirs in every
 * view, the classic ones only where the view lists several.
 */
export function rowMailboxLabel(
	{ mailboxOf, showMailboxLabels }: Pick<ReturnType<typeof useMessageAccess>, "mailboxOf" | "showMailboxLabels">,
	mailboxId: string | null | undefined,
	{ glass, labels }: { glass: boolean; labels: MessageListLabels },
) {
	if (labels === "off") return null;
	const mailbox = mailboxOf(mailboxId);
	if (glass) return <GlassMailboxTag mailbox={mailbox} />;
	if (!showMailboxLabels) return null;
	return <MessageMailboxLabel mailbox={mailbox} variant={labels === "full" ? "full" : "compact"} />;
}
