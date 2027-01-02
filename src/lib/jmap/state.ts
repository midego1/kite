import type { JmapContext } from "./types";
import { readMailState, readStateAfterWrites } from "./changes";
import { getJmapRevision } from "./revision";

/**
 * One state for emails, threads and mailboxes: a position in the mail change log (`changes.ts`), which every message,
 * folder, mailbox and sharing write moves and Email/changes, Thread/changes and Mailbox/changes continue from. Before
 * migration 0120 it is the revision digest, which only says that something changed.
 */
export async function currentEmailState(ctx: JmapContext): Promise<string> {
	return (await readMailState(ctx)) ?? getJmapRevision(ctx);
}

/**
 * The state the getters and queries of one request answer: the first one read in it, before any of their data. An
 * Email/get chained after an Email/query then answers the state from before the query's ids were read, so a change
 * that lands between the two is reported by /changes instead of missing from both. Set methods read
 * `currentEmailState` for `ifInState` and their oldState.
 */
export function getEmailState(ctx: JmapContext): Promise<string> {
	if (!ctx.requestState) {
		const state = currentEmailState(ctx);
		ctx.requestState = state;
		state.catch(() => {
			if (ctx.requestState === state) ctx.requestState = undefined;
		});
	}
	return ctx.requestState;
}

export async function getMailboxState(ctx: JmapContext, emailState?: string): Promise<string> {
	return emailState ?? getEmailState(ctx);
}

/**
 * A set method's newState: `oldState` moved past the method's own writes only (`readStateAfterWrites`), each named
 * `<type>:<object id>` as the log names it (`email:<message id>`, `folder:<folder id>`). When it cannot be read the
 * writes stand and must still be answered, so it is the old state: /changes then reports them again.
 */
export async function stateAfterWrites(ctx: JmapContext, oldState: string, own: Iterable<string>): Promise<string> {
	try {
		return (await readStateAfterWrites(ctx, oldState, new Set(own))) ?? (await currentEmailState(ctx));
	} catch (error) {
		console.error("The JMAP state after a set method could not be read", error);
		return oldState;
	}
}
