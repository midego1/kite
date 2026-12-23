import { getMailboxAddress, getMailboxName } from "@/components/mailbox-selector-utils";
import type { MailboxOption } from "@/components/mailbox-provider";
import { getEmailAddress, splitEmailAddressList } from "@/lib/email/address";
import { recipientContactName } from "@/lib/email/recipient-display";
import { formatUserDate, getUserTimeZone, zonedDateFields } from "@/lib/time/utils";

/** How many recipients the reader's short line names before it counts the rest. */
const NAMED_RECIPIENTS = 3;

/**
 * Who a message went to, for its one-line header: To and Cc by name, and by the mailbox's own name when it is one of
 * the user's. The addresses are in the details below that line.
 */
export function shortRecipients(
	message: { toAddr: string | null; ccAddr?: string | null },
	mailboxes: readonly MailboxOption[],
): string {
	const own = new Map(mailboxes.map((mailbox) => [getMailboxAddress(mailbox).toLowerCase(), getMailboxName(mailbox)]));
	const names = [...splitEmailAddressList(message.toAddr), ...splitEmailAddressList(message.ccAddr)].map(
		(entry) => own.get(getEmailAddress(entry).trim().toLowerCase()) ?? recipientContactName(entry),
	);
	if (names.length <= NAMED_RECIPIENTS) return names.join(", ");
	return `${names.slice(0, NAMED_RECIPIENTS).join(", ")}, +${names.length - NAMED_RECIPIENTS}`;
}

export type ReaderTime = {
	/** Beside the sender where there is room: the time today, the day and time this year, else the day and year. */
	line: string;
	/** The same in a narrow pane: the time today, else the day. */
	narrow: string;
	/** Everything, for the title and the details. */
	complete: string;
};

const TIME = { hour: "2-digit", minute: "2-digit" } as const;
const DAY = { month: "short", day: "2-digit" } as const;

export function readerTime(createdAt: string, now: Date = new Date()): ReaderTime {
	const complete = formatUserDate(createdAt, { ...DAY, year: "numeric", ...TIME });
	const zone = getUserTimeZone();
	const date = zonedDateFields(new Date(createdAt), zone);
	const today = zonedDateFields(now, zone);
	if (date.toISOString().slice(0, 10) === today.toISOString().slice(0, 10)) {
		const time = formatUserDate(createdAt, TIME);
		return { line: time, narrow: time, complete };
	}
	if (date.getUTCFullYear() === today.getUTCFullYear())
		return { line: formatUserDate(createdAt, { ...DAY, ...TIME }), narrow: formatUserDate(createdAt, DAY), complete };
	const day = formatUserDate(createdAt, { ...DAY, year: "numeric" });
	return { line: day, narrow: day, complete };
}
