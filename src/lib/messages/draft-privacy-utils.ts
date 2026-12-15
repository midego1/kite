/** The status of an unsent message. */
export const DRAFT_STATUS = "draft";
/** The status of a composer template (the Templates module). */
const TEMPLATE_STATUS = "template";

/**
 * Statuses private to the user who wrote the message: drafts and composer templates. A template is stored like a
 * draft in the author's mailbox, so it is kept from the other members the same way (adapted from Mailflare abdec09c,
 * GHSA-rg7w-93gf-m7vg).
 */
export const PRIVATE_STATUSES: readonly string[] = [DRAFT_STATUS, TEMPLATE_STATUS];

function isPrivateStatus(status: string): boolean {
	return PRIVATE_STATUSES.includes(status);
}

/**
 * Drafts and templates are private to the user who wrote them (`messages.userId`), even in a shared mailbox and
 * even to the mailbox's owner or an admin: anyone else is told the message does not exist.
 */
export function isHiddenDraft(row: { status: string; userId: string }, viewerId: string): boolean {
	return isPrivateStatus(row.status) && row.userId !== viewerId;
}

/**
 * Whether a status change would move a message into or out of Drafts (or a template out of the templates). Either
 * would change who can see it (a draft or template is private, everything else is shared with the mailbox), so a
 * draft leaves Drafts only by being sent or deleted, a template only by being deleted, and nothing else is ever
 * turned into either.
 */
export function isDraftMoveRefused(currentStatus: string, targetStatus: string): boolean {
	if (currentStatus === targetStatus) return false;
	return isPrivateStatus(currentStatus) || isPrivateStatus(targetStatus);
}

/** The warning on removing a member's access to a shared mailbox, which deletes their (private) drafts in it. */
export const REMOVE_ACCESS_DESCRIPTION = "Their drafts in this mailbox will be deleted. This can't be undone.";
