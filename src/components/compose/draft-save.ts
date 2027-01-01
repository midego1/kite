import type { Dispatch, SetStateAction } from "react";
import { authFetch } from "@/lib/auth/client";
import { D1_PRIMARY_READ_HEADER } from "@/lib/d1-session-utils";
import { t } from "@/lib/i18n/translator";
import type { DraftUploads } from "./closed-message-types";
import { withoutAttachmentIds } from "./draft-autosave-utils";
import { draftAsked } from "./draft-versions";
import type { ComposeAttachment, ComposeDraftSnapshot, ComposeStoredAttachment } from "./types";

export type AutosaveSetters = {
	setDraftId: (draftId: string) => void;
	setAttachments: Dispatch<SetStateAction<ComposeAttachment[]>>;
	setStoredAttachments: Dispatch<SetStateAction<ComposeStoredAttachment[]>>;
	reportError: (toast: { type: "error"; message: string }) => void;
	/** Why the draft does not hold what the composer shows, on screen until a save works (null). */
	setUnsaved: Dispatch<SetStateAction<UnsavedDraft | null>>;
};

/**
 * `again`: the same save may work later, so the composer offers to try it. `reason` is set where it offers something
 * else: the draft is gone, or somebody changed it elsewhere; for `files` the text is stored and some files are not.
 */
export type UnsavedDraft = { message: string; again: boolean; reason?: "gone" | "changed" | "files" };

type SaveEvents = {
	/** The server's answer to the text is in. */
	answered: (draftId: string | null) => void;
	/** The draft is gone for good. */
	gone: () => void;
	/** The draft holds another version than this tab knows. */
	changed: (version: string) => void;
};

/** The draft was deleted or sent somewhere else. */
export function sayGone(setters: Pick<AutosaveSetters, "setUnsaved">) {
	setters.setUnsaved({
		message: t(
			"This draft was deleted or sent somewhere else, so your changes cannot be saved. They are only in this window.",
		),
		again: false,
		reason: "gone",
	});
}

/** A save failed, or is taking so long that it counts as failed until it is answered. */
export function sayUnsaved(setters: AutosaveSetters) {
	// A draft that is too large, or gone, stays so, whatever else goes wrong meanwhile.
	setters.setUnsaved((current) =>
		current && current.reason !== "files"
			? current
			: { message: t("Your latest changes are not saved. They are only in this window."), again: true },
	);
}

/** The draft holds a version from another tab or device: the person chooses between that one and what is here. */
export function sayChanged(setters: Pick<AutosaveSetters, "setUnsaved">) {
	setters.setUnsaved((current) =>
		current?.reason === "changed"
			? current
			: {
					message: t(
						"This draft was changed somewhere else, so your latest changes are not saved. They are only in this window.",
					),
					again: false,
					reason: "changed",
				},
	);
}

type SaveAnswer = { draft?: { id: string }; error?: string; code?: string; version?: string };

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
	// Which version these words were written on: over any other one they are not saved.
	const asked = draftAsked(existingId, next.payload);
	const res = await authFetch(existingId ? `/api/drafts/${existingId}` : "/api/drafts", {
		method: existingId ? "PATCH" : "POST",
		waitForAccount: true,
		// Compared with the draft as it is now: a read replica that is behind would show an older version of this tab's own.
		headers: { "Content-Type": "application/json", [D1_PRIMARY_READ_HEADER]: "1" },
		body: JSON.stringify({ ...next.payload, expected: asked.expected }),
	}).catch((error: unknown) => {
		failed();
		throw error;
	});
	const data = (await res.json().catch(() => ({}))) as SaveAnswer;
	const savedId = res.ok ? (data.draft?.id ?? null) : null;
	asked.answered(res.status, savedId);
	events.answered(savedId);
	// The composer has moved on (sent, deleted, another draft), and what it says now is not about this save.
	if (stale()) return savedId;
	if (res.status === 409 && data.code === "DRAFT_CHANGED" && data.version) {
		events.changed(data.version);
		return null;
	}
	// The server refuses some saves for good (409, 403): say so, or what is typed next would be lost without a word.
	if (res.status === 409 || res.status === 403) {
		setters.reportError({ type: "error", message: data.error ?? t("Could not save the draft") });
	}
	if (res.status === 404 && existingId) {
		// No save can work any more, so none is offered.
		events.gone();
		sayGone(setters);
	} else if (res.status === 413)
		// Every later save fails the same way until the draft is shorter, so this stays while the person types on.
		setters.setUnsaved({
			message: t(
				"This draft is too large to save. Your latest changes are only in this window. Make the message shorter to save it again.",
			),
			again: false,
		});
	else if (res.ok) {
		// A file that could not be stored is tried again with this save, and stays said until that worked.
		const filesLeft = withoutAttachmentIds(next.attachments, uploads.tried).length > 0;
		setters.setUnsaved((current) => (current?.reason === "files" && filesLeft ? current : null));
	} else failed();
	if (savedId && next.storeAttachments) {
		uploads.storing = storeDraftAttachments(savedId, next.attachments, uploads, setters);
		try {
			await uploads.storing;
		} finally {
			uploads.storing = null;
		}
	}
	return savedId;
}

/** The draft holds `files` now, as `rows`. */
export function noteStored(uploads: DraftUploads, files: ComposeAttachment[], rows: ComposeStoredAttachment[]) {
	for (const { id } of files) {
		uploads.tried.add(id);
		uploads.stored.add(id);
	}
	uploads.rows.push(...rows);
	// The server leaves an empty file out, and answers the others in order.
	const originals = files.filter(({ file }) => file.size > 0);
	if (originals.length === rows.length) rows.forEach(({ id }, at) => uploads.originals.set(id, originals[at].file));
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
		const rows = result.attachments ?? [];
		noteStored(uploads, pending, rows);
		setters.setStoredAttachments((current) => [...current, ...rows]);
		setters.setAttachments((current) => withoutAttachmentIds(current, stored));
		setters.setUnsaved((current) => (current?.reason === "files" ? null : current));
	} catch (cause) {
		if (retryable) for (const attachment of pending) uploads.tried.delete(attachment.id);
		// Files the draft could not keep stay in the composer and go out with the send request.
		const reason = cause instanceof Error && cause.message ? cause.message : "the request failed";
		const message = t("Could not save the attachments with the draft ({reason}). They will still be sent.", { reason });
		if (retryable) setters.setUnsaved((current) => current ?? { message, again: true, reason: "files" });
		else setters.reportError({ type: "error", message });
	}
}
