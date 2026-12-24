import type {
	FolderCount,
	MailboxCount,
	MessageCounts,
	MessageCountsDelta,
	MessageFolder,
	MessageUnreadDelta,
} from "@/hooks/types";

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
 * The part of a change that the counts of `scope` (one mailbox id, several joined by commas, or null for all) include:
 * reading a message in one mailbox leaves the counts of another alone.
 */
export function countsDeltaInScope(delta: MessageCountsDelta, scope: string | null | undefined): MessageCountsDelta {
	if (!scope) return delta;
	const ids = new Set(scope.split(","));
	const byMailbox = delta.mailboxInboxUnreadDeltas;
	const inScope = byMailbox && Object.fromEntries(Object.entries(byMailbox).filter(([id]) => ids.has(id)));
	return {
		inboxUnreadDelta: inScope
			? Object.values(inScope).reduce((sum, change) => sum + change, 0)
			: delta.inboxUnreadDelta,
		mailboxInboxUnreadDeltas: inScope,
		elsewhere: delta.elsewhere && ids.has(delta.elsewhere.mailboxId) ? delta.elsewhere : undefined,
	};
}

function withUnread<T extends { unread: number }>(count: T, change: number): T {
	return { ...count, unread: Math.max(0, count.unread + change) };
}

/** `folders` with the unread of each one named moved; one that is not there stays out. */
function moveFolders<T extends Partial<Record<MessageFolder, FolderCount>>>(
	folders: T,
	names: readonly MessageFolder[],
	change: number,
): T {
	const next = { ...folders };
	for (const name of names) {
		const count = folders[name];
		if (count) next[name] = withUnread(count, change);
	}
	return next;
}

/** One message's change outside the Inbox numbers: Starred, the user's folder, and its mailbox's own unread. */
function applyElsewhere(counts: MessageCounts, delta: MessageUnreadDelta): MessageCounts {
	const { mailboxId, folders, folderId, inInbox, unreadDelta } = delta;
	const custom = folderId ? counts.customFolders?.[folderId] : undefined;
	return {
		folders: moveFolders(counts.folders, folders, unreadDelta),
		customFolders:
			folderId && custom
				? { ...counts.customFolders, [folderId]: withUnread(custom, unreadDelta) }
				: counts.customFolders,
		mailboxes: counts.mailboxes.map((count) => {
			if (count.mailboxId !== mailboxId) return count;
			const moved = inInbox ? count : withUnread(count, unreadDelta);
			return moved.folders ? { ...moved, folders: moveFolders(moved.folders, folders, unreadDelta) } : moved;
		}),
	};
}

/**
 * The counts after an optimistic read or unread change: the Inbox's own unread and, per mailbox, the unread of each
 * mailbox the change touched (and its Inbox entry when the answer carried the breakdown), then what the message counts
 * for elsewhere. Never below zero; the next answer from the server replaces it.
 */
export function applyMessageCountsDelta(counts: MessageCounts, delta: MessageCountsDelta): MessageCounts {
	const inboxUnreadDelta = delta.inboxUnreadDelta ?? 0;
	const byMailbox = delta.mailboxInboxUnreadDeltas;
	const next =
		!inboxUnreadDelta && !byMailbox
			? counts
			: {
					...counts,
					folders: inboxUnreadDelta ? moveFolders(counts.folders, ["inbox"], inboxUnreadDelta) : counts.folders,
					mailboxes: byMailbox
						? counts.mailboxes.map((count) => {
								const change = byMailbox[count.mailboxId];
								if (!change) return count;
								// The mailbox's own unread moves whether or not the answer carried a breakdown (it is opt-in); the
								// breakdown's Inbox entry only when it is there.
								const moved = withUnread(count, change);
								return moved.folders ? { ...moved, folders: moveFolders(moved.folders, ["inbox"], change) } : moved;
							})
						: counts.mailboxes,
				};
	return delta.elsewhere ? applyElsewhere(next, delta.elsewhere) : next;
}
