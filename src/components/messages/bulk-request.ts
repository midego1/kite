import type { BulkMessagePayload, BulkMessageResponse } from "@/app/api/messages/bulk/types";
import { requestConfirmation } from "@/components/ui/confirm-dialog-utils";
import { authFetch } from "@/lib/auth/client";
import { forgetConversations } from "@/lib/local-copy/local-copy";
import { draftDeletionConfirmation, draftsNeedingConfirmation } from "./bulk-request-utils";

/** Posts one bulk-action request as the server sees it, with no drafts-confirmation handling of its own: a
 * caller that batches a selection across several requests (`runBulkMessageAction`) decides how to combine
 * what each batch says before asking about it, rather than this function asking once per batch. */
export function postBulkMessageBatch(payload: BulkMessagePayload, deleteDrafts?: boolean): Promise<Response> {
	// Already now: a tab closed before the answer must not leave the text of deleted or reported mail in this browser.
	if (payload.action !== "read" && payload.action !== "unread") forgetConversations(payload.messageIds ?? []);
	return authFetch("/api/messages/bulk", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(deleteDrafts ? { ...payload, deleteDrafts } : payload),
	});
}

/**
 * Posts a bulk message action. When a Delete or Trash selection holds the user's own drafts, the server changes
 * nothing and says how many; this asks first, because a draft is deleted for good rather than moved to Trash,
 * and sends the request again with `deleteDrafts`. Resolves to null when the user cancels.
 */
export async function postBulkMessageAction(payload: BulkMessagePayload): Promise<Response | null> {
	const response = await postBulkMessageBatch(payload);
	if (response.status !== 409) return response;
	const body = (await response
		.clone()
		.json()
		.catch(() => null)) as BulkMessageResponse | null;
	const drafts = draftsNeedingConfirmation(response.status, body);
	if (drafts === null) return response;
	if (!(await requestConfirmation(draftDeletionConfirmation(drafts)))) return null;
	return postBulkMessageBatch(payload, true);
}
