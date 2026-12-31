import toast from "react-hot-toast";
import { t } from "@/lib/i18n/translator";
import { deleteKnownDraft } from "./draft-versions";

/** Deletes the draft of a message that was sent, unless it holds another version, which was not sent. */
export async function deleteSentDraft(draftId: string) {
	const answer = await deleteKnownDraft(draftId).catch(() => null);
	if (answer?.status === 409) toast(t("Your message was sent. The other version of it is still in Drafts."));
	window.dispatchEvent(new CustomEvent("kite:messages-changed", { detail: { changedIds: [] } }));
}
