import type { JmapContext } from "./types";
import { readMailState } from "./changes";
import { getJmapRevision } from "./revision";

/**
 * One state for emails, threads and mailboxes: a position in the mail change log (`changes.ts`), which every message,
 * folder, mailbox and sharing write moves and Email/changes, Thread/changes and Mailbox/changes continue from. Before
 * migration 0120 it is the revision digest, which only says that something changed.
 */
export async function getEmailState(ctx: JmapContext): Promise<string> {
	return (await readMailState(ctx)) ?? getJmapRevision(ctx);
}

export async function getMailboxState(ctx: JmapContext, emailState?: string): Promise<string> {
	return emailState ?? getEmailState(ctx);
}
