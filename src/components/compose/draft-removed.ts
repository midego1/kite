import { announceMessagesLeftView } from "@/components/messages/left-view-utils";

/**
 * A draft was discarded or sent. The glass reader showing it returns to its list (a phone would otherwise keep an
 * empty reader); the classic design is left as it was.
 */
export function announceDraftRemoved(draftId: string | null) {
	if (!draftId || document.documentElement.dataset.inbox !== "glass") return;
	announceMessagesLeftView({ kind: "delete", ids: [draftId] });
}
