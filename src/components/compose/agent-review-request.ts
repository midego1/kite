import type { OpenedSendReview, ReviewSnapshot } from "@/components/agent/send-review-types";
import { authFetch } from "@/lib/auth/client";
import { t } from "@/lib/i18n/translator";
import { draftAsked, draftSeen } from "./draft-versions";
import { responseError } from "./response-error-utils";
import type { ComposeAttachment, ComposeDraftPayload, ComposeStoredAttachment } from "./types";
import { fetchDraft } from "./utils";

type Steps = {
	/** The composer's files are on the draft now. */
	stored: (files: ComposeStoredAttachment[]) => void;
	/** The draft holds another version than this tab knows. */
	changed: (version: string) => void;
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
	if (files.length > 0) steps.stored(await storeFiles(draftId, files));
	const asked = draftAsked(draftId, payload);
	const updated = await authFetch(`/api/drafts/${draftId}`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			...payload,
			scheduledAt: scheduledAt?.toISOString() ?? null,
			expected: asked.expected,
		}),
	});
	asked.answered(updated.status, updated.ok ? draftId : null);
	if (updated.status === 409) {
		const refused = (await updated.clone().json()) as { code?: string; version?: string };
		if (refused.code === "DRAFT_CHANGED" && refused.version) steps.changed(refused.version);
	}
	if (!updated.ok) throw new Error(await responseError(updated, "Could not save the draft for review"));
	const current = await fetchDraft(draftId);
	if (!current.agent) throw new Error("AI draft metadata is missing");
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
	return {
		approvalId: result.approvalId,
		snapshot: result.snapshot,
		unfamiliarRecipients: result.unfamiliarRecipients ?? [],
	};
}
