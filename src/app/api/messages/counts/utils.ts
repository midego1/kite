import type { FolderCount, MailboxCount, MessageCounts, MessageFolder } from "@/hooks/types";
import { isSentFolderStatus } from "@/lib/messages/send-state-utils";
import { SCREENING_STATUS } from "@/lib/screener/screener-utils";
import type { CountableFolder, MessageCountRow } from "./types";

export function getMessageFolder(row: MessageCountRow): CountableFolder {
	if (row.status === SCREENING_STATUS) return "screener";
	if (row.snoozedUntil && row.snoozedUntil > new Date()) return "snoozed";
	if (row.status === "trash") return "trash";
	if (row.status === "spam") return "spam";
	if (row.status === "archived") return "archived";
	if (row.direction === "inbound" && row.status === "received" && !row.folderId) return "inbox";
	if (row.direction === "outbound" && isSentFolderStatus(row.status)) return "sent";
	if (row.direction === "outbound" && row.status === "draft") return "drafts";
	return null;
}

export function createEmptyFolderCounts(): MessageCounts["folders"] {
	return {
		inbox: { total: 0, unread: 0 },
		starred: { total: 0, unread: 0 },
		snoozed: { total: 0, unread: 0 },
		sent: { total: 0, unread: 0 },
		drafts: { total: 0, unread: 0 },
		archived: { total: 0, unread: 0 },
		spam: { total: 0, unread: 0 },
		trash: { total: 0, unread: 0 },
		screener: { total: 0, unread: 0 },
	};
}

function addTo(count: FolderCount, weight: number, unread: boolean) {
	count.total += weight;
	if (unread) count.unread += weight;
}

const MESSAGE_FOLDERS = new Set<string>(Object.keys(createEmptyFolderCounts()));

/**
 * The folders whose per-mailbox numbers a caller asked for with `?breakdown=inbox,sent`; anything else in the list is
 * ignored. Without the parameter the answer carries no per-mailbox breakdown at all, which keeps it small for the many
 * callers that only read the totals.
 */
export function parseCountsBreakdown(value: string | null): ReadonlySet<MessageFolder> {
	const folders = new Set<MessageFolder>();
	for (const name of value?.split(",") ?? []) {
		const folder = name.trim();
		if (MESSAGE_FOLDERS.has(folder)) folders.add(folder as MessageFolder);
	}
	return folders;
}

/**
 * Adds the grouped rows up per folder, per user folder and per mailbox. `breakdown` names the folders each
 * `mailboxes[]` entry also counts on its own (`folders`); it holds only folders with mail, so a folder the mailbox has
 * nothing in is left out, and it is absent when nothing was asked for.
 */
export function buildMessageCounts(
	rows: MessageCountRow[],
	breakdown: ReadonlySet<MessageFolder> = new Set(),
): MessageCounts {
	const folders = createEmptyFolderCounts();
	const customFolders: MessageCounts["customFolders"] = {};
	const mailboxMap = new Map<string, MailboxCount>();

	for (const row of rows) {
		const weight = row.total ?? 1;
		const folder = getMessageFolder(row);
		const unread = row.direction === "inbound" && !row.read;
		// The same query's rows, grouped by mailbox as well: the per-mailbox breakdown costs no extra read.
		let mailboxCount: MailboxCount | undefined;
		if (row.mailboxId) {
			mailboxCount = mailboxMap.get(row.mailboxId);
			if (!mailboxCount) {
				mailboxCount = { mailboxId: row.mailboxId, total: 0, unread: 0, inbox: 0 };
				if (breakdown.size > 0) mailboxCount.folders = {};
				mailboxMap.set(row.mailboxId, mailboxCount);
			}
		}
		const add = (name: MessageFolder) => {
			addTo(folders[name], weight, unread);
			// A grouped row counts at least one message, so an entry made here never has a total of 0.
			if (weight > 0 && mailboxCount?.folders && breakdown.has(name))
				addTo((mailboxCount.folders[name] ??= { total: 0, unread: 0 }), weight, unread);
		};
		// Held mail counts only toward the Screener, not toward starred, folders or the mailbox totals.
		if (folder === "screener") {
			add("screener");
			continue;
		}
		if (row.starred) add("starred");
		if (folder) add(folder);

		if (row.folderId) {
			const folderCount = customFolders[row.folderId] ?? { total: 0, unread: 0 };
			folderCount.total += weight;
			if (unread) folderCount.unread += weight;
			customFolders[row.folderId] = folderCount;
		}

		if (!mailboxCount) continue;
		mailboxCount.total += weight;
		if (unread) mailboxCount.unread += weight;
		if (folder === "inbox") mailboxCount.inbox += weight;
	}

	return {
		folders,
		customFolders,
		mailboxes: Array.from(mailboxMap.values()),
	};
}

export function getFolderLabelCount(folder: MessageFolder, counts: MessageCounts["folders"]) {
	return counts[folder].unread;
}
