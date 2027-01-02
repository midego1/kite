"use client";

import clsx from "clsx";
import { Paperclip } from "lucide-react";
import { ContactAvatar } from "@/components/contacts/contact-avatar";
import { useT } from "@/lib/i18n/use-t";
import { formatUserDate } from "@/lib/time/utils";
import { cn } from "@/lib/utils";
import { getConversationRecipients, getConversationSenderEmail } from "./conversation-thread-utils";
import type { ConversationLineProps } from "./conversation-thread-types";
import { SenderAuthBadge } from "./sender-auth-badge";
import { ViaAccountChip } from "./via-account-chip";

/** An earlier or later message of the conversation in the classic reader: its sender, and what opens and folds it. */
export function ClassicConversationLine({
	message,
	sender,
	read,
	expanded,
	onToggle,
	warning,
	attachmentCount,
	mailboxId,
	fullRecipientAddresses,
	actions,
}: ConversationLineProps) {
	const t = useT();
	const outbound = message.direction === "outbound";
	const senderEmail = getConversationSenderEmail(message);
	const recipients = getConversationRecipients(message, fullRecipientAddresses ? "full" : "address");
	return (
		<div className="flex w-full flex-wrap items-start gap-x-3 py-4">
			<button
				type="button"
				onClick={onToggle}
				aria-expanded={expanded}
				className="flex min-w-0 flex-1 basis-40 items-center gap-3 text-start cursor-pointer"
			>
				<ContactAvatar
					mailboxId={mailboxId}
					address={message.fromAddr}
					name={sender}
					hasManagedAvatar={message.fromContactHasAvatar}
					managedAvatarUrl={outbound && mailboxId ? `/api/mailboxes/${mailboxId}/avatar` : undefined}
					className={expanded ? "mt-1" : undefined}
				/>
				<span className="min-w-0 flex-1">
					<div className="flex flex-col">
						<span
							className={cn(
								"reading-font truncate text-sm font-semibold mt-1",
								read || outbound ? "text-neutral-900" : "font-semibold text-neutral-900",
							)}
						>
							<span dir="auto">{sender}</span>
							<SenderAuthBadge warning={warning} className="ms-1" />
							{expanded && <span className="text-xs ms-1 opacity-50 font-normal">&lt;{senderEmail}&gt;</span>}
						</span>
						{expanded && recipients && (
							<span className="text-xs font-normal text-neutral-500">{t("to {recipients}", { recipients })}</span>
						)}
					</div>
					{!expanded && (
						<span
							dir="auto"
							className={clsx(
								!read ? "font-semibold" : "text-neutral-500",
								"reading-font block truncate text-start text-[13px]",
							)}
						>
							{message.snippet || t("No preview")}
						</span>
					)}
				</span>
			</button>
			<span className={clsx(!read ? "font-semibold" : "", "flex shrink-0 items-center gap-2 text-xs me-2 mt-2")}>
				<ViaAccountChip message={message} filter className="font-medium" />
				{attachmentCount > 0 && (
					<Paperclip
						className="h-3.5 w-3.5"
						aria-label={t("{count, plural, one {# attachment} other {# attachments}}", {
							count: attachmentCount,
						})}
					/>
				)}
				{formatUserDate(message.createdAt, {
					month: "short",
					day: "2-digit",
					year: "numeric",
					hour: "2-digit",
					minute: "2-digit",
				})}
			</span>
			{actions}
		</div>
	);
}
