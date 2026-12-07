import type { Message } from "@/hooks/types";
import { t } from "@/lib/i18n/translator";

/** How much of a row is unread: of a conversation its messages, of a single message one or none. */
export type ReadCounts = { unread: number; total: number };

type ReadFields = Pick<Message, "direction" | "read" | "threadMessageIds" | "threadCount" | "threadUnread">;

export function rowReadCounts(message: ReadFields): ReadCounts {
	if (!message.threadMessageIds) {
		return { unread: message.direction === "inbound" && !message.read ? 1 : 0, total: message.threadCount ?? 1 };
	}
	const total = message.threadCount ?? message.threadMessageIds.length;
	return { unread: Math.min(message.threadUnread ?? 0, total), total };
}

/**
 * The share of the read mark that is filled, in eighths: nothing when read, all of it when everything is unread, and
 * otherwise from one to seven, so a partly read conversation never looks like either.
 */
export function readMarkShare(unread: number, total: number): number {
	if (unread <= 0) return 0;
	if (unread >= total) return 8;
	return Math.min(7, Math.max(1, Math.round((unread / total) * 8)));
}

/** The read mark in words, for assistive technology. */
export function readMarkLabel(unread: number, total: number): string {
	if (unread <= 0) return t("Read.");
	if (unread >= total) return t("Unread.");
	return t("{unread} of {total} unread.", { unread, total });
}

/** The sector of the mark for one to seven eighths, clockwise from the top of a 16×16 box. */
export function readMarkSector(eighths: number): string {
	const angle = (eighths / 8) * Math.PI * 2;
	const x = (8 + 6 * Math.sin(angle)).toFixed(2);
	const y = (8 - 6 * Math.cos(angle)).toFixed(2);
	return `M8 8V2A6 6 0 ${eighths > 4 ? 1 : 0} 1 ${x} ${y}Z`;
}
