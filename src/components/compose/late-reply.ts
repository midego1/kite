import { hasLeftAccount, tabAccount } from "@/lib/auth/tab-account";
import { deleteKnownDraft } from "./draft-versions";
import type { LateReply } from "./use-send-holds-types";

/** Rises with every composer asked for and every reply started: what was asked for last is what the person wants. */
let asked = 0;

/** Drafts opened on purpose. One can be the draft of a reply still being made, which Drafts lists before its answer. */
const chosen = new Set<string>();

/** A composer was asked for (with the draft it opens), so a reply still being made is not wanted on top of it. */
export function composerAsked(draftId?: string | null) {
	asked += 1;
	if (draftId) chosen.add(draftId);
}

/**
 * Makes the draft of a reply or a forward and opens it, unless the person went on with something else meanwhile: another
 * composer or reply, another page, or typing anywhere. Then its draft, which holds nothing of theirs, is deleted again;
 * one that another tab or device wrote in by then stays (`draftSeen` when it was made). A reply that has to wait for a
 * send (use-send-holds.ts) is asked again when it is about to open: `open` hands `late` on to where that happens.
 */
export async function openReplyWhenMade(
	create: () => Promise<string>,
	open: (draftId: string, late: LateReply) => void,
) {
	const own = (asked += 1);
	const path = window.location.pathname;
	const account = tabAccount();
	let typed = false;
	const noteTyping = () => (typed = true);
	const stopNoting = () => window.removeEventListener("input", noteTyping, true);
	const isWanted = () => own === asked && !typed && window.location.pathname === path && !hasLeftAccount(account);
	window.addEventListener("input", noteTyping, true);
	let draftId: string;
	try {
		draftId = await create();
	} catch (error) {
		stopNoting();
		throw error;
	}
	const late: LateReply = {
		mayOpen() {
			if (!isWanted()) late.drop();
			else stopNoting();
			return isWanted();
		},
		drop() {
			stopNoting();
			// One the person opened is theirs now, and nothing is asked as somebody else. Best effort: a draft that stays
			// is in Drafts, and nothing is said, since nothing was lost.
			if (chosen.has(draftId) || hasLeftAccount(account)) return;
			void deleteKnownDraft(draftId)
				.then(() => window.dispatchEvent(new CustomEvent("kite:messages-changed", { detail: { changedIds: [] } })))
				.catch(() => {});
		},
	};
	// One that is not wanted any more must not take the place of a composer that waits.
	if (isWanted()) open(draftId, late);
	else late.drop();
}
