"use client";

import { Paperclip, Star } from "lucide-react";
import { splitEmailAddressList } from "@/lib/email/address";
import { useT } from "@/lib/i18n/use-t";
import type { ConversationLineProps } from "./conversation-thread-types";
import { getConversationSenderEmail } from "./conversation-thread-utils";
import { GlassMessageHead, GlassMessageTime } from "./glass-message-head";
import { GlassReadMark } from "./glass-read-mark";
import { readMarkLabel } from "./glass-row-utils";
import { RecipientList } from "./recipient-list";
import { SenderAuthBadge } from "./sender-auth-badge";
import { ViaAccountChip } from "./via-account-chip";

/**
 * An earlier or later message of the conversation in the glass reader. Folded it is one line, the read mark, the
 * sender, the start of the text and the time, and all of it opens the message; open, it has the same head as the
 * message being read, and the sender's name folds it again.
 */
export function GlassConversationLine({
	message,
	sender,
	read,
	starred,
	expanded,
	onToggle,
	warning,
	attachmentCount,
	mailboxId,
	fullRecipientAddresses,
	actions,
}: ConversationLineProps & { starred: boolean }) {
	const t = useT();
	const unread = message.direction === "inbound" && !read ? 1 : 0;
	const ccEntries = splitEmailAddressList(message.ccAddr);
	const recipients = (entries: string[]) => (
		<RecipientList entries={entries} mailboxId={mailboxId} style={fullRecipientAddresses ? "full" : "address"} />
	);
	return (
		<GlassMessageHead
			folded={!expanded}
			name={
				<button type="button" onClick={onToggle} aria-expanded={expanded} className="glass-msg-toggle">
					{!expanded && (
						<>
							<GlassReadMark unread={unread} total={1} />
							<span className="sr-only">{readMarkLabel(unread, 1)}</span>
						</>
					)}
					<span className="glass-msg-from">
						<span dir="auto">{sender}</span>
						<SenderAuthBadge warning={warning} />
					</span>
					{!expanded && (
						<>
							<span dir="auto" className="glass-msg-snip">
								{message.snippet || t("No preview")}
							</span>
							<span className="glass-msg-flags">
								{starred && (
									<>
										<Star aria-hidden="true" className="glass-row-starred" />
										<span className="sr-only">{t("Starred")}</span>
									</>
								)}
								<ViaAccountChip message={message} compact />
								{attachmentCount > 0 && (
									<Paperclip
										role="img"
										aria-label={t("{count, plural, one {# attachment} other {# attachments}}", {
											count: attachmentCount,
										})}
									/>
								)}
							</span>
							<GlassMessageTime createdAt={message.createdAt} />
						</>
					)}
				</button>
			}
			message={message}
			detailsOpen={warning !== null}
			details={{
				from: <span dir="ltr">{getConversationSenderEmail(message)}</span>,
				to: recipients(splitEmailAddressList(message.toAddr)),
				cc: ccEntries.length > 0 && recipients(ccEntries),
			}}
			aside={
				<>
					<ViaAccountChip message={message} filter />
					{actions}
				</>
			}
		/>
	);
}
