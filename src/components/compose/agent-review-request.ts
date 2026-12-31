import { D1_PRIMARY_READ_HEADER } from "@/lib/d1-session-utils";
import type { OpenedSendReview, ReviewSnapshot } from "@/components/agent/send-review-types";
import { authFetch } from "@/lib/auth/client";
import { t } from "@/lib/i18n/translator";
import { draftAsked, draftSeen } from "./draft-versions";
import { responseError } from "./response-error-utils";
import type { ComposeAttachment, ComposeDraftPayload, ComposeStoredAttachment, DraftResponse } from "./types";
import type { useDraftAutosave } from "./use-draft-autosave";
import { fetchDraft } from "./utils";

type Steps = {
	/** The composer's files are on the draft now. */
	stored: (files: ComposeStoredAttachment[]) => void;
	/** Told what the draft holds, also once the composer is closed. */
	autosave: Pick<ReturnType<typeof useDraftAutosave>, "filesStored" | "setOtherVersion" | "handBack">;
	saved: (revision: number) => void;
	/** Files the review found missing. */
	missing: (ids: string[]) => Promise<void>;
};

async function storeFiles(draftId: string, files: ComposeAttachment[]) {
	const form = new FormData();
	for (const attachment of files) form.append("attachments", attachment.file);
	const uploaded = await authFetch(`/api/drafts/${draftId}/attachments`, { method: "POST", body: form });
	const result = (await uploaded.json()) as { attachments?: ComposeStoredAttachment[]; error?: string };
	if (!uploaded.ok) throw new Error(result.error || t("Could not add attachments to the draft"));
	return result.attachments ?? [];
}

/** Saves an assistant draft as it stands and asks for its send review. Throws with what to say when that fails. */
export async function requestAgentReview(
	draftId: string,
	payload: ComposeDraftPayload,
	files: ComposeAttachment[],
	scheduledAt: Date | null,
	steps: Steps,
): Promise<OpenedSendReview> {
	if (files.length > 0) {
		const rows = await storeFiles(draftId, files);
		steps.autosave.filesStored(files, rows);
		steps.stored(rows);
	}
	const asked = draftAsked(draftId, payload);
	const updated = await authFetch(`/api/drafts/${draftId}`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json", [D1_PRIMARY_READ_HEADER]: "1" },
		body: JSON.stringify({
			...payload,
			scheduledAt: scheduledAt?.toISOString() ?? null,
			expected: asked.expected,
		}),
	});
	asked.answered(updated.status, updated.ok ? draftId : null);
	if (updated.status === 409) {
		const refused = (await updated.clone().json()) as { code?: string; version?: string };
		if (refused.code === "DRAFT_CHANGED" && refused.version) steps.autosave.setOtherVersion(refused.version);
	}
	if (!updated.ok) throw new Error(await responseError(updated, "Could not save the draft for review"));
	const saved = (await updated.json()) as DraftResponse;
	const current = await fetchDraft(draftId, { primary: true });
	if (!current.agent) throw new Error("AI draft metadata is missing");
	// Another tab wrote between the save and this read: nobody here has seen that, so it is not what is reviewed.
	if (current.version && current.version !== saved.draft?.version) {
		steps.autosave.setOtherVersion(current.version);
		throw new Error(t("This draft was changed somewhere else"));
	}
	draftSeen(draftId, current.version);
	steps.saved(current.agent.revision);
	const response = await authFetch("/api/agent/approvals", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ draftId, expectedRevision: current.agent.revision }),
	});
	const result = (await response.json()) as {
		approvalId?: string;
		snapshot?: ReviewSnapshot;
		unfamiliarRecipients?: string[];
		error?: string;
		missing?: string[];
	};
	if (result.missing) await steps.missing(result.missing);
	if (!response.ok || !result.approvalId || !result.snapshot)
		throw new Error(result.error || t("Could not create review"));
	// The draft holds what is reviewed; what is written after it is the composer's to look after again.
	steps.autosave.handBack();
	return {
		approvalId: result.approvalId,
		snapshot: result.snapshot,
		unfamiliarRecipients: result.unfamiliarRecipients ?? [],
	};
}
