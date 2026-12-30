import type { Dispatch, SetStateAction } from "react";
import { authFetch } from "@/lib/auth/client";
import { t } from "@/lib/i18n/translator";
import type { DraftUploads } from "./closed-message-types";
import { withoutAttachmentIds } from "./draft-autosave-utils";
import type { ComposeAttachment, ComposeDraftSnapshot, ComposeStoredAttachment } from "./types";

export type AutosaveSetters = {
	setDraftId: (draftId: string) => void;
	setAttachments: Dispatch<SetStateAction<ComposeAttachment[]>>;
	setStoredAttachments: Dispatch<SetStateAction<ComposeStoredAttachment[]>>;
	reportError: (toast: { type: "error"; message: string }) => void;
	/** Why the draft does not hold what the composer shows, on screen until a save works (null). */
	setUnsaved: Dispatch<SetStateAction<UnsavedDraft | null>>;
};

/** `again`: the same save may work later, so the composer offers to try it. */
export type UnsavedDraft = { message: string; again: boolean };

/** What the save tells the composer: the server's answer to the text is in, and whether the draft is gone for good. */
type SaveEvents = { answered: (draftId: string | null) => void; gone: () => void };

/** A save failed, or is taking so long that it counts as failed until it is answered. */
export function sayUnsaved(setters: AutosaveSetters) {
	// A draft that is too large, or gone, stays so, whatever else goes wrong meanwhile.
	setters.setUnsaved(
		(current) =>
			current ?? { message: t("Your latest changes are not saved. They are only in this window."), again: true },
	);
}

/** One save of `next` to the draft `existingId` (null: a new one), and of its files. The draft's id, or null. */
export async function saveDraftSnapshot(
	next: ComposeDraftSnapshot,
	existingId: string | null,
	stale: () => boolean,
	uploads: DraftUploads,
	setters: AutosaveSetters,
	events: SaveEvents,
): Promise<string | null> {
	const failed = () => {
		if (!stale()) sayUnsaved(setters);
	};
	const res = await authFetch(existingId ? `/api/drafts/${existingId}` : "/api/drafts", {
		method: existingId ? "PATCH" : "POST",
		waitForAccount: true,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(next.payload),
	}).catch((error: unknown) => {
		failed();
		throw error;
	});
	const data = (await res.json().catch(() => ({}))) as { draft?: { id: string }; error?: string };
	const savedId = res.ok ? (data.draft?.id ?? null) : null;
	events.answered(savedId);
	// The server refuses some saves for good (409, 403): say so, or what is typed next would be lost without a word.
	if (res.status === 409 || res.status === 403) {
		setters.reportError({ type: "error", message: data.error ?? t("Could not save the draft") });
	}
	if (res.status === 404 && existingId) {
		// No save can work any more, so none is offered.
		events.gone();
		if (!stale())
			setters.setUnsaved({
				message: t(
					"This draft was deleted or sent somewhere else, so your changes cannot be saved. They are only in this window.",
				),
				again: false,
			});
	} else if (res.status === 413)
		// Every later save fails the same way until the draft is shorter, so this stays while the person types on.
		setters.setUnsaved({
			message: t(
				"This draft is too large to save. Your latest changes are only in this window. Make the message shorter to save it again.",
			),
			again: false,
		});
	else if (res.ok) setters.setUnsaved(null);
	else failed();
	if (savedId && next.storeAttachments && !stale())
		await storeDraftAttachments(savedId, next.attachments, uploads, setters);
	return savedId;
}

async function storeDraftAttachments(
	draftId: string,
	files: ComposeAttachment[],
	uploads: DraftUploads,
	setters: AutosaveSetters,
) {
	const pending = withoutAttachmentIds(files, uploads.tried);
	if (pending.length === 0) return;
	for (const attachment of pending) uploads.tried.add(attachment.id);
	const form = new FormData();
	for (const attachment of pending) form.append("attachments", attachment.file);
	let retryable = true;
	try {
		const res = await authFetch(`/api/drafts/${draftId}/attachments`, {
			method: "POST",
			body: form,
			waitForAccount: true,
		});
		retryable = res.status === 408 || res.status === 429 || res.status >= 500;
		const result = (await res.json().catch(() => ({}))) as { attachments?: ComposeStoredAttachment[]; error?: string };
		if (!res.ok) throw new Error(result.error || "the server refused them");
		const stored = new Set(pending.map((attachment) => attachment.id));
		for (const attachmentId of stored) uploads.stored.add(attachmentId);
		uploads.rows.push(...(result.attachments ?? []));
		setters.setStoredAttachments((current) => [...current, ...(result.attachments ?? [])]);
		setters.setAttachments((current) => withoutAttachmentIds(current, stored));
	} catch (cause) {
		if (retryable) for (const attachment of pending) uploads.tried.delete(attachment.id);
		// Files the draft could not keep stay in the composer and go out with the send request.
		const reason = cause instanceof Error && cause.message ? cause.message : "the request failed";
		setters.reportError({
			type: "error",
			message: t("Could not save the attachments with the draft ({reason}). They will still be sent.", { reason }),
		});
	}
}
