"use client";

import { ContactAvatar } from "@/components/contacts/contact-avatar";
import { ContactCard } from "@/components/contacts/contact-card";
import { GlassMessageHead } from "@/components/messages/glass-message-head";
import { RecipientList } from "@/components/messages/recipient-list";
import { SenderAuthBadge } from "@/components/messages/sender-auth-badge";
import { ViaAccountChip } from "@/components/messages/via-account-chip";
import { splitEmailAddressList } from "@/lib/email/address";
import { useT } from "@/lib/i18n/use-t";
import { formatUserDate } from "@/lib/time/utils";
import type { ReaderMessageHeadProps } from "./reader-message-head-types";

/** Who the open message is from and to, and when: a definition list in the glass design, a sender line in classic. */
export function ReaderMessageHead({
	glass,
	message,
	via,
	fromName,
	fromAddress,
	toEntries,
	ownAddress,
	ownAddresses,
	warning,
	fullRecipientAddresses,
	menu,
}: ReaderMessageHeadProps) {
	const t = useT();
	const ccEntries = splitEmailAddressList(message.ccAddr);
	const bccEntries = splitEmailAddressList(message.bccAddr);
	const recipients = (entries: string[]) => (
		<RecipientList
			entries={entries}
			mailboxId={message.mailboxId}
			style={fullRecipientAddresses ? "full" : "address"}
		/>
	);
	const sender = (
		<ContactCard
			mailboxId={message.mailboxId}
			address={message.fromAddr}
			name={fromName}
			ownAddress={ownAddress}
			ownAddresses={ownAddresses}
			tooltip={false}
			triggerClassName="block max-w-full truncate rounded-sm text-start hover:underline"
		>
			{fromName}
		</ContactCard>
	);
	const viaChip = <ViaAccountChip message={{ direction: message.direction, via }} filter />;
	const sentOn = formatUserDate(message.createdAt, {
		month: "short",
		day: "2-digit",
		year: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	});

	if (glass) {
		return (
			<GlassMessageHead
				from={
					<>
						<b dir="auto">{sender}</b> <span dir="ltr">{fromAddress}</span> <SenderAuthBadge warning={warning} />
					</>
				}
				to={recipients(toEntries)}
				cc={ccEntries.length > 0 && recipients(ccEntries)}
				bcc={bccEntries.length > 0 && recipients(bccEntries)}
				date={sentOn}
				aside={
					<>
						{viaChip}
						{menu}
					</>
				}
			/>
		);
	}

	return (
		<div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 pb-5">
			<div className="flex min-w-0 items-start gap-3">
				<ContactAvatar
					mailboxId={message.mailboxId}
					address={message.fromAddr}
					name={fromName}
					// No avatar request for a sender who has none; a reply without the flag (an older server) still tries.
					hasManagedAvatar={message.direction === "inbound" && message.fromContactHasAvatar !== false}
					managedAvatarUrl={
						message.direction === "outbound" && message.mailboxId
							? `/api/mailboxes/${message.mailboxId}/avatar`
							: undefined
					}
					className="mt-2"
				/>
				<div className="flex-1 min-w-0">
					<p className="text-sm text-neutral-900 mt-1.25 flex flex-row items-center gap-1 w-full  overflow-hidden">
						<b dir="auto" className="min-w-0 whitespace-nowrap">
							{sender}
						</b>{" "}
						<span dir="ltr" className="text-neutral-500 text-xs flex-1 overflow-hidden text-ellipsis min-w-0">
							&lt;{fromAddress}&gt;
						</span>
						<SenderAuthBadge warning={warning} className="shrink-0" />
					</p>
					<p className="text-xs text-neutral-500">
						{t("to")} {recipients(toEntries)}
					</p>
					{ccEntries.length > 0 && (
						<p className="text-xs text-neutral-500">
							{t("cc")} {recipients(ccEntries)}
						</p>
					)}
					{bccEntries.length > 0 && (
						<p className="text-xs text-neutral-500">
							{t("bcc")} {recipients(bccEntries)}
						</p>
					)}
				</div>
			</div>
			<div className="flex shrink-0 items-center gap-2">
				{viaChip}
				<p className="text-xs">{sentOn}</p>
				{menu}
			</div>
		</div>
	);
}
