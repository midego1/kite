import type { BulkMessageResponse, MessageRestoreState } from "@/app/api/messages/bulk/types";
import toast from "react-hot-toast";
import { showRetryToast, showUndoToast } from "@/components/ui/undo-toast";
import { authFetch } from "@/lib/auth/client";
import { BULK_ACTION_BATCH_SIZE, chunkArray } from "./bulk-action-batch-utils";
import { describeDraftsDeleted, describeSendPendingRefused } from "./bulk-request-utils";
import { t } from "@/lib/i18n/translator";

export function describeUndoableMove(action: string, count: number): string | null {
	const subject = count === 1 ? t("Message") : `${count} messages`;
	if (action === "trash") return `${subject} moved to Trash`;
	if (action === "archive") return `${subject} archived`;
	if (action === "spam") return count === 1 ? t("Reported as spam") : `${count} messages reported as spam`;
	return null;
}

/**
 * A restore applies each state in one sequential server-side loop (undoing a report's training needs its own
 * receipt lookup), so a large Undo is sent in bounded batches too, the same reasoning as `runBulkMessageAction`.
 * When a later batch fails, the ones before it have already restored their messages; instead of losing that and
 * reporting a plain failure, this offers to retry exactly the states that never ran.
 */
export async function restoreMessages(states: MessageRestoreState[]): Promise<void> {
	let superseded = 0;
	let done = 0;
	try {
		for (const batch of chunkArray(states, BULK_ACTION_BATCH_SIZE)) {
			let response: Response;
			try {
				response = await authFetch("/api/messages/bulk", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ action: "restore", restore: batch }),
				});
			} catch {
				offerRestoreRetry(states.slice(done), done, states.length);
				return;
			}
			if (!response.ok) {
				offerRestoreRetry(states.slice(done), done, states.length);
				return;
			}
			const data = (await response.json().catch(() => null)) as BulkMessageResponse | null;
			superseded += data?.superseded ?? 0;
			done += batch.length;
		}
	} finally {
		window.dispatchEvent(
			new CustomEvent("kite:messages-changed", { detail: { changedIds: states.map(({ id }) => id) } }),
		);
	}
	if (superseded) toast(SUPERSEDED_NOTICE);
}

/** The states a failed restore batch never reached, offered as a Retry instead of a silent, incomplete Undo. */
function offerRestoreRetry(remaining: MessageRestoreState[], done: number, total: number) {
	showRetryToast(
		t("Undid {done} of {total}. The rest could not be undone.", { done, total }),
		t("Retry"),
		() => restoreMessages(remaining),
		t("Could not undo the rest. Please try again."),
	);
}

/** Offers to undo an archive or trash the bulk endpoint reported previous states for. */
export function offerUndoForMove(action: string, response: BulkMessageResponse | null) {
	// Drafts in the selection were deleted for good, so they are reported apart and never part of the Undo.
	if (response?.draftsDeleted) toast(describeDraftsDeleted(response.draftsDeleted));
	// Messages waiting to be sent stay where they are, apart from the rest of the selection.
	if (response?.sendPendingRefused) toast(describeSendPendingRefused(response.sendPendingRefused));
	const states = response?.undo ?? [];
	const message = describeUndoableMove(action, states.length);
	if (!message || states.length === 0) return;
	offerUndo(message, response);
}

const SUPERSEDED_NOTICE = "Not undone: a newer decision about this mail is still in place. Undo that one first.";

const TRAINING_KEPT_NOTICE =
	"Moved back. What the filter learned can't be undone until the database update is applied.";

/** An Undo toast for `states`; a report whose training could not be recorded says so once it is undone. */
export function offerUndo(message: string, response: BulkMessageResponse | null) {
	const states = response?.undo ?? [];
	showUndoToast(message, async () => {
		await restoreMessages(states);
		if (response?.trainingUndoUnavailable) toast(TRAINING_KEPT_NOTICE);
	});
}
