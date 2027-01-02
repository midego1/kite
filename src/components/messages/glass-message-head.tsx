"use client";

import { ChevronDown } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { useSelectedMailbox } from "@/components/mailbox-provider";
import { useT } from "@/lib/i18n/use-t";
import { readerTime, shortRecipients } from "./glass-message-head-utils";

/** A message's time: with the day while there is room, shorter in a narrow pane, complete in its title. */
export function GlassMessageTime({ createdAt }: { createdAt: string }) {
	const { line, narrow, complete } = readerTime(createdAt);
	return (
		<time dateTime={createdAt} title={complete} className="glass-msg-time">
			<span className="glass-msg-time-line">{line}</span>
			<span className="glass-msg-time-narrow">{narrow}</span>
		</time>
	);
}

/**
 * One line above a message in the glass reader: who wrote it, to whom by name, when, and the message's own actions.
 * The recipients open its addresses and complete date as a definition list, which starts open when there is something
 * to check about the sender. A folded message is its name alone, which is then the whole row; it stays the same
 * element when the message opens, so the focus stays on it.
 */
export function GlassMessageHead({
	name,
	folded = false,
	message,
	detailsOpen = false,
	details,
	aside,
}: {
	/** The sender: their contact card, or the button that folds an earlier message again. */
	name: ReactNode;
	folded?: boolean;
	message: { toAddr: string | null; ccAddr?: string | null; createdAt: string };
	detailsOpen?: boolean;
	details: { from: ReactNode; to: ReactNode; cc?: ReactNode; bcc?: ReactNode };
	aside: ReactNode;
}) {
	const t = useT();
	const id = useId();
	const { mailboxes } = useSelectedMailbox();
	const [open, setOpen] = useState(detailsOpen);
	if (folded)
		return (
			<div className="glass-msg-head">
				<div className="glass-msg-line">{name}</div>
			</div>
		);
	const recipients = shortRecipients(message, mailboxes);
	const rows = [
		{ id: "from", label: t("From"), value: details.from },
		{ id: "to", label: t("To"), value: details.to },
		{ id: "cc", label: t("Cc"), value: details.cc },
		{ id: "bcc", label: t("Bcc"), value: details.bcc },
		{ id: "date", label: t("Date"), value: readerTime(message.createdAt).complete },
	].filter((row) => row.value);
	return (
		<div className="glass-msg-head">
			<div className="glass-msg-line">
				{name}
				{/* Parts of the line itself; in a narrow reader a line of their own under the name. */}
				<div className="glass-msg-meta">
					<button
						type="button"
						className="glass-msg-to"
						title={t("Addresses and date")}
						aria-expanded={open}
						aria-controls={open ? id : undefined}
						onClick={() => setOpen(!open)}
					>
						<span dir="auto">{recipients ? t("to {recipients}", { recipients }) : t("Details")}</span>
						<ChevronDown aria-hidden="true" />
					</button>
					<GlassMessageTime createdAt={message.createdAt} />
				</div>
				<div className="glass-msg-aside">{aside}</div>
			</div>
			{open && (
				<dl id={id} className="glass-msg-details">
					{rows.map((row) => (
						<div key={row.id} data-head-row={row.id}>
							<dt>{row.label}</dt>
							<dd>{row.value}</dd>
						</div>
					))}
				</dl>
			)}
		</div>
	);
}
