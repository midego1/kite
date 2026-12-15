import type { FolderCount, MailboxCount, MessageCounts, MessageCountsDelta, MessageFolder } from "@/hooks/types";

const NONE: FolderCount = { total: 0, unread: 0 };

/**
 * One mailbox's numbers for one folder, from the `mailboxes[]` of `/api/messages/counts`: the rail's per-mailbox Inbox
 * unread and the lane heads ("N unread", "N drafts", "N sent"). A mailbox or folder the answer leaves out has none.
 */
export function mailboxFolderCount(
	counts: readonly MailboxCount[],
	mailboxId: string,
	folder: MessageFolder,
): FolderCount {
	const entry = counts.find((count) => count.mailboxId === mailboxId);
	return entry?.folders?.[folder] ?? NONE;
}

/** The same for several mailboxes added up, as the All mailboxes entry lists them. */
export function sumMailboxFolderCount(
	counts: readonly MailboxCount[],
	mailboxIds: readonly string[],
	folder: MessageFolder,
): FolderCount {
	const ids = new Set(mailboxIds);
	let total = 0;
	let unread = 0;
	for (const count of counts) {
		if (!ids.has(count.mailboxId)) continue;
		const value = count.folders?.[folder];
		if (!value) continue;
		total += value.total;
		unread += value.unread;
	}
	return { total, unread };
}

/**
 * The counts after an optimistic read or unread change in the Inbox list: the Inbox's own unread and, per mailbox, the
 * unread of each mailbox the change touched (and its Inbox entry when the answer carried the breakdown). Never below zero; the next answer from the server replaces it.
 */
export function applyMessageCountsDelta(counts: MessageCounts, delta: MessageCountsDelta): MessageCounts {
	const inboxUnreadDelta = delta.inboxUnreadDelta ?? 0;
	const byMailbox = delta.mailboxInboxUnreadDeltas;
	if (!inboxUnreadDelta && !byMailbox) return counts;
	return {
		...counts,
		folders: inboxUnreadDelta
			? {
					...counts.folders,
					inbox: { ...counts.folders.inbox, unread: Math.max(0, counts.folders.inbox.unread + inboxUnreadDelta) },
				}
			: counts.folders,
		mailboxes: byMailbox
			? counts.mailboxes.map((count) => {
					const change = byMailbox[count.mailboxId];
					if (!change) return count;
					// The mailbox's own unread moves whether or not the answer carried a breakdown (it is opt-in); the
					// breakdown's Inbox entry only when it is there.
					const inbox = count.folders?.inbox;
					return {
						...count,
						unread: Math.max(0, count.unread + change),
						...(inbox
							? { folders: { ...count.folders, inbox: { ...inbox, unread: Math.max(0, inbox.unread + change) } } }
							: {}),
					};
				})
			: counts.mailboxes,
	};
}
