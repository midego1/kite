"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { authFetch } from "@/lib/auth/client";
import { hasLeftAccount, saveBeforeSwitch, tabAccount } from "@/lib/auth/tab-account";
import {
	autosaveKey,
	createDraftSaveQueue,
	createRequestedDraftKey,
	isStored,
	withoutAttachmentIds,
} from "./draft-autosave-utils";
import type { ComposeAttachment, ComposeDraftSnapshot, ComposeStoredAttachment } from "./types";
import { t } from "@/lib/i18n/translator";

const AUTOSAVE_DELAY_MS = 900;

type AutosaveSetters = {
	setDraftId: (draftId: string) => void;
	setAttachments: Dispatch<SetStateAction<ComposeAttachment[]>>;
	setStoredAttachments: Dispatch<SetStateAction<ComposeStoredAttachment[]>>;
	reportError: (toast: { type: "error"; message: string }) => void;
	/** Why the draft does not hold what the composer shows, on screen until a save works (null). */
	setUnsaved: Dispatch<SetStateAction<UnsavedDraft | null>>;
};

/** `again`: the same save may work later, so the composer offers to try it. */
export type UnsavedDraft = { message: string; again: boolean };

/** Composer files the autosave already tried to store on the draft, those it stored, and what the draft calls them. */
type DraftUploads = { tried: Set<string>; stored: Set<string>; rows: ComposeStoredAttachment[] };

/** What `onLost` learns beside the message: when the composer closed, and the files stored on the draft since. */
export type LostWith = { closedAt: number; stored: ComposeStoredAttachment[] };

/**
 * Saves the composer to its draft 900 ms after the last change, one save at a
 * time, and stores the composer's files on the draft. A change still waiting
 * when the composer unmounts is saved then instead of being dropped. A
 * snapshot equal to what the draft will hold after the saves already asked for
 * is not saved again, so a revert made while a save is in flight is saved like
 * any other edit, and nothing is saved while `paused` (a send review is open).
 *
 * A switch or a sign-out asks whether the draft holds everything (`saveAll`); after a failed save it saves once more
 * on the next try, unless a send review is open or the composer gave the message up (`cancelPendingSave`). A composer
 * that closes asks the same, and hands what the draft then does not hold to `onLost`.
 *
 * The setters must be stable (React state setters): the save queue keeps the
 * ones from the first render.
 */
export function useDraftAutosave(
	snapshot: ComposeDraftSnapshot | null,
	setters: AutosaveSetters,
	{
		paused = false,
		onLost,
	}: {
		paused?: boolean;
		onLost?: (snapshot: ComposeDraftSnapshot, draftId: string | null, lostWith: LostWith) => void;
	} = {},
) {
	const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	// The debounced save not started yet; it still runs if the composer closes first.
	const pendingSave = useRef<ComposeDraftSnapshot | null>(null);
	// What the composer holds now, saved or not.
	const latest = useRef(snapshot);
	const pausedNow = useRef(paused);
	// What the composer held when it was sent or deleted: saving it again could bring the draft back.
	const givenUp = useRef<ComposeDraftSnapshot | null>(null);
	// A loaded draft as the composer first held it (`markOpened`): closed like that, nothing of the person's is unsaved.
	const opened = useRef<{ payload: string | null } | null>(null);
	const lost = useRef(onLost);
	useEffect(() => {
		lost.current = onLost;
	});
	const [{ account, draftSaves, uploads, requested }] = useState(() => {
		const created: DraftUploads = { tried: new Set(), stored: new Set(), rows: [] };
		// The draft and content the saves asked for so far leave on the server.
		const requested = createRequestedDraftKey<ComposeDraftSnapshot>();
		// Whose message this is: once the tab switched to another account, nothing of it is saved as theirs.
		const account = tabAccount();
		return {
			account,
			uploads: created,
			requested,
			draftSaves: createDraftSaveQueue<ComposeDraftSnapshot>({
				save: async (next, existingId, stale) => {
					if (hasLeftAccount(account)) return null;
					let saved: string | null = null;
					try {
						saved = await saveDraftSnapshot(next, existingId, stale, created, setters);
						return saved;
					} finally {
						requested.settle(next, saved && !stale() ? autosaveKey(saved, next) : null);
					}
				},
				discard: (id) => void authFetch(`/api/drafts/${id}`, { method: "DELETE" }).catch(() => {}),
				onDraftId: setters.setDraftId,
				onDropped: () => requested.forget(),
			}),
		};
	});

	/** Queues a save and remembers what it will leave on the draft. */
	const enqueueSave = useCallback(
		(next: ComposeDraftSnapshot) => {
			if (opened.current?.payload && opened.current.payload !== JSON.stringify(next.payload)) opened.current = null;
			requested.request(next, autosaveKey(draftSaves.draftId, next));
			return draftSaves.enqueue(next);
		},
		[draftSaves, requested],
	);

	useEffect(() => {
		latest.current = snapshot;
		pausedNow.current = paused;
		if (snapshot && opened.current && !opened.current.payload)
			opened.current.payload = JSON.stringify(snapshot.payload);
		// A save while a send review is open would change the draft under the review and void it.
		const next =
			snapshot && !paused && requested.needsSave(autosaveKey(draftSaves.draftId, snapshot)) ? snapshot : null;
		pendingSave.current = next;
		if (!next) return;
		const timer = setTimeout(() => {
			pendingSave.current = null;
			void enqueueSave(next);
		}, AUTOSAVE_DELAY_MS);
		saveTimer.current = timer;
		return () => clearTimeout(timer);
	}, [draftSaves, enqueueSave, paused, requested, snapshot]);

	/** Saves what is still waiting for the debounce now and resolves once every save has finished. */
	const flush = useCallback((): Promise<void> => {
		if (saveTimer.current) clearTimeout(saveTimer.current);
		const last = pendingSave.current;
		pendingSave.current = null;
		return last ? enqueueSave(last) : draftSaves.idle();
	}, [draftSaves, enqueueSave]);

	const holds = useCallback(
		(snapshot: ComposeDraftSnapshot) => isStored(snapshot, draftSaves.draftId, uploads.stored, requested),
		[draftSaves, requested, uploads],
	);

	/** Whether the draft holds everything the composer does once the last save is done. */
	const saveAll = useCallback(async (): Promise<boolean> => {
		for (;;) {
			// Nothing waits to be saved, so what the draft lacks after this is a save that failed: it is tried again.
			const again = !pendingSave.current;
			await flush();
			// Another try that waited for the same save may have queued its retry by now, which `holds` would count.
			while (draftSaves.busy) await draftSaves.idle();
			const last = latest.current;
			if (!last || holds(last)) return true;
			// Typed while the save was on its way.
			if (pendingSave.current) continue;
			if (!again || pausedNow.current || last === givenUp.current) return false;
			await enqueueSave(last);
			if (!holds(last)) return false;
		}
	}, [draftSaves, enqueueSave, flush, holds]);

	// Switching account or signing out in this tab saves the last words first, while they can still go out as theirs.
	useEffect(() => saveBeforeSwitch(saveAll), [saveAll]);

	// Closing the composer (or opening another draft) unmounts it; save what was typed in the last moment.
	useEffect(() => {
		return () => {
			if (hasLeftAccount(account)) return void flush();
			// Closed or not, a switch right after still waits for it.
			const forget = saveBeforeSwitch(saveAll);
			// The composer as it was when it closed, not as a later one is.
			const keep = lost.current;
			const closedAt = performance.now();
			const shown = uploads.rows.length;
			void saveAll()
				.then((saved) => {
					const last = latest.current;
					// Sent or deleted, under review (which saves by itself), or a draft nobody changed.
					if (saved || !last || last === givenUp.current || pausedNow.current) return;
					if (opened.current?.payload === JSON.stringify(last.payload) && !last.attachments.length) return;
					if (hasLeftAccount(account)) return;
					// A file stored by now is the draft's: kept as the composer's own, it would be stored a second time.
					const unstored = { ...last, attachments: withoutAttachmentIds(last.attachments, uploads.stored) };
					keep?.(unstored, draftSaves.draftId, { closedAt, stored: uploads.rows.slice(shown) });
				})
				.finally(forget);
		};
	}, [account, draftSaves, flush, saveAll, uploads]);

	/** Whether the draft lacks something the composer holds now. */
	const lacks = useCallback(() => !!latest.current && !holds(latest.current), [holds]);

	return {
		draftSaves,
		/** Composer files already stored on the draft, which a send must not upload again. */
		storedUploads: uploads.stored as ReadonlySet<string>,
		saveAll,
		lacks,
		/** Saves `snapshot` now, whatever the composer shows, and says whether the draft then holds all of it. */
		save: (next: ComposeDraftSnapshot) => enqueueSave(next).then(() => holds(next)),
		/** A stored draft was put into the composer: until it is changed, closing it loses nothing. */
		markOpened() {
			opened.current = { payload: null };
		},
		/** The message is the composer's again after `cancelPendingSave`, with nothing sent or deleted. */
		takeUp() {
			givenUp.current = null;
		},
		/** Drops the debounced save that has not started; sending and deleting do not want it. */
		cancelPendingSave() {
			if (saveTimer.current) clearTimeout(saveTimer.current);
			pendingSave.current = null;
			givenUp.current = latest.current;
		},
	};
}

async function saveDraftSnapshot(
	next: ComposeDraftSnapshot,
	existingId: string | null,
	stale: () => boolean,
	uploads: DraftUploads,
	setters: AutosaveSetters,
): Promise<string | null> {
	const failed = () => {
		if (stale()) return;
		// A draft that is too large stays so, whatever else goes wrong meanwhile.
		setters.setUnsaved(
			(current) =>
				current ?? {
					message: t("Your latest changes are not saved. They are only in this window."),
					again: true,
				},
		);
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
	// The server refuses some saves for good (409, 403): say so, or what is typed next would be lost without a word.
	if (res.status === 409 || res.status === 403) {
		setters.reportError({ type: "error", message: data.error ?? t("Could not save the draft") });
	}
	// Every later save fails the same way until the draft is shorter, so this stays while the person types on.
	if (res.status === 413)
		setters.setUnsaved({
			message: t(
				"This draft is too large to save. Your latest changes are only in this window. Make the message shorter to save it again.",
			),
			again: false,
		});
	else if (res.ok) setters.setUnsaved(null);
	else failed();
	const savedId = res.ok ? (data.draft?.id ?? null) : null;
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
