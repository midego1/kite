import { saveBeforeSwitch } from "@/lib/auth/tab-account";
import type { DraftSaveQueue } from "./draft-autosave-types";
import type { OutgoingMessage } from "./outgoing-message-types";

/** A switch waits this long for the server's word on a message; then it is kept as a draft, for which time must be left. */
const ANSWER_WAIT_MS = 1_000;

/**
 * Looks after a message from Send until the server answered: the composer is empty meanwhile, and once the tab has
 * another account a refusal reaches nobody. A switch or a sign-out in between waits for the answer; without one, or
 * after a refusal, `snapshot` is saved to its draft first, and the switch does not happen.
 */
export function lookAfterMessage<T>(
	draftSaves: DraftSaveQueue<T>,
	save: (snapshot: T) => Promise<void>,
	snapshot: T | null,
): OutgoingMessage {
	// Set once the request leaves and the composer is empty; before that its own draft is still the queue's.
	let sent: { draftId: string | null } | null = null;
	let kept = false;
	let answer: (accepted: boolean) => void = () => {};
	const answered = new Promise<boolean>((resolve) => (answer = resolve));

	const forget = saveBeforeSwitch(async () => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const waited = new Promise<boolean>((resolve) => (timer = setTimeout(resolve, ANSWER_WAIT_MS, false)));
		const accepted = await Promise.race([answered, waited]);
		clearTimeout(timer);
		if (accepted) return true;
		if (!snapshot) return false;
		if (sent && !kept) {
			draftSaves.reset(sent.draftId);
			kept = true;
		}
		await save(snapshot);
		return false;
	});

	function end(accepted: boolean) {
		const draftId = kept ? draftSaves.draftId : (sent?.draftId ?? null);
		sent = null;
		answer(accepted);
		forget();
		return draftId;
	}

	return {
		leaves(draftId) {
			sent = { draftId };
		},
		accepted() {
			const draftId = end(true);
			// A draft still being created is discarded by the queue.
			if (kept) draftSaves.reset(null);
			return draftId;
		},
		refused() {
			return { draftId: end(false), kept };
		},
		forget,
	};
}
