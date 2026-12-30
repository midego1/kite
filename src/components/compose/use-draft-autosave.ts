"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { authFetch } from "@/lib/auth/client";
import { hasLeftAccount, hasSignedOut, saveBeforeSwitch, tabAccount } from "@/lib/auth/tab-account";
import {
	askBeforeLeaving,
	closedMessageFor,
	closingSaveFor,
	dropClosedMessage,
	keepClosedMessage,
	keptMessage,
	trackClosingSave,
	updateClosedMessage,
} from "./closed-message-store";
import type { ClosedMessage, ClosingSave, DraftUploads } from "./closed-message-types";
import {
	autosaveKey,
	createDraftSaveQueue,
	createRequestedDraftKey,
	isStored,
	withoutAttachmentIds,
} from "./draft-autosave-utils";
import { saveDraftSnapshot, sayUnsaved, type AutosaveSetters, type UnsavedDraft } from "./draft-save";
import { createFollowedSave } from "./followed-save";
import type { ComposeAttachment, ComposeDraftSnapshot, ComposeStoredAttachment } from "./types";

export type { UnsavedDraft };

const AUTOSAVE_DELAY_MS = 900;
/**
 * A save the server has not answered after this long is said to have failed. It is not given up: a later save waits
 * behind it, so it cannot land afterwards and put older words over newer ones.
 */
const SAVE_LIMIT_MS = 10_000;

/** The draft holding this content: the same words on another draft, or on none, are not stored. */
const contentKey = (draftId: string | null, { payload }: ComposeDraftSnapshot) => JSON.stringify([draftId, payload]);

type Options = {
	paused?: boolean;
	/** The composer holds what it will not change by itself any more: its mailbox's signature is in. */
	ready?: boolean;
	/** What is kept of this message when the composer closes and the draft does not hold it (closed-message-store.ts). */
	describe?: (
		snapshot: ComposeDraftSnapshot,
		draftId: string | null,
		/** Files stored on the draft since the composer closed. */
		stored: ComposeStoredAttachment[],
	) => ClosedMessage;
};

/**
 * Saves the composer to its draft 900 ms after the last change, one save at a
 * time, and stores the composer's files on the draft. A change still waiting
 * when the composer unmounts is saved then instead of being dropped. A
 * snapshot equal to what the draft will hold after the saves already asked for
 * is not saved again, so a revert made while a save is in flight is saved like
 * any other edit, and nothing is saved while `paused` (a send review is open).
 *
 * While the draft does not hold what the composer shows, leaving the page asks
 * first. A switch or a sign-out asks whether it holds everything (`saveAll`);
 * after a failed save it saves once more on the next try, unless a send review
 * is open or the composer gave the message up (`cancelPendingSave`).
 *
 * A composer that closes keeps its message until the last save has worked
 * (`describe`), and a composer opened for that draft takes it over (`takeIn`):
 * its saves then wait behind the ones still on their way.
 *
 * The setters must be stable (React state setters): the save queue keeps the
 * ones from the first render.
 */
export function useDraftAutosave(
	snapshot: ComposeDraftSnapshot | null,
	setters: AutosaveSetters,
	{ paused = false, ready = true, describe }: Options = {},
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
	const described = useRef(describe);
	useEffect(() => {
		described.current = describe;
	});
	const [{ account, draftSaves, uploads, requested, followed, known }] = useState(() => {
		const uploads: DraftUploads = { tried: new Set(), stored: new Set(), rows: [] };
		// The draft and content the saves asked for so far leave on the server.
		const requested = createRequestedDraftKey<ComposeDraftSnapshot>();
		// Whose message this is: once the tab switched to another account, nothing of it is saved as theirs.
		const account = tabAccount();
		const followed = createFollowedSave(uploads, setters);
		/** What the server has said so far. */
		const known = {
			/** `contentKey` of what the draft holds, or null when that is not known. */
			stored: null as string | null,
			/** The id of a draft just created, before its files are stored. */
			createdId: null as string | null,
			gone: false,
			/** The key of the kept message this composer took over and has yet to show. */
			taken: null as string | null,
			learned: null as ((draftId: string) => void) | null,
		};
		return {
			account,
			uploads,
			requested,
			followed,
			known,
			draftSaves: createDraftSaveQueue<ComposeDraftSnapshot>({
				save: async (next, existingId, stale) => {
					if (hasLeftAccount(account)) return null;
					let saved: string | null = null;
					// From now, the wait for an earlier composer's save included.
					const limit = setTimeout(() => {
						if (!stale()) sayUnsaved(setters);
					}, SAVE_LIMIT_MS);
					try {
						if (!(await followed.turn())) return null;
						const target = existingId ?? followed.draftId();
						if (known.stored !== contentKey(target, next)) known.stored = null;
						saved = await saveDraftSnapshot(next, target, stale, uploads, setters, {
							answered(draftId) {
								clearTimeout(limit);
								if (!draftId || stale()) return;
								known.stored = contentKey(draftId, next);
								known.createdId = draftId;
								known.learned?.(draftId);
							},
							gone: () => (known.gone = true),
						});
						return saved;
					} finally {
						clearTimeout(limit);
						requested.settle(next, saved && !stale() ? autosaveKey(saved, next) : null);
					}
				},
				discard: (id) => void authFetch(`/api/drafts/${id}`, { method: "DELETE" }).catch(() => {}),
				onDraftId: setters.setDraftId,
				onDropped: () => requested.forget(),
			}),
		};
	});

	/** Whether the draft lacks something the composer holds now, as far as the server has said. */
	const unstored = useCallback(() => {
		const next = latest.current;
		if (!next || next === givenUp.current) return false;
		const before = opened.current;
		const asOpened = before && (before.payload === null || before.payload === JSON.stringify(next.payload));
		if (asOpened && !next.attachments.length) return false;
		if (withoutAttachmentIds(next.attachments, uploads.stored).length > 0) return true;
		return !asOpened && known.stored !== contentKey(draftSaves.draftId, next);
	}, [draftSaves, known, uploads]);
	// Only while there is something to lose: a listener that is always there holds up reloads (boot-stall-utils.ts).
	const asking = useRef<{ mounted: boolean; stop: (() => void) | null }>({ mounted: false, stop: null });
	const check = useCallback(() => {
		const { mounted, stop } = asking.current;
		// A closed composer's message is the store's to ask about.
		const wanted = mounted && unstored();
		if (wanted === !!stop) return;
		if (stop) {
			stop();
			asking.current.stop = null;
			return;
		}
		const ask = (event: Event) => {
			if (unstored() && !hasLeftAccount(account) && !hasSignedOut()) askBeforeLeaving(event);
		};
		window.addEventListener("beforeunload", ask);
		asking.current.stop = () => window.removeEventListener("beforeunload", ask);
	}, [account, unstored]);
	useEffect(() => {
		asking.current.mounted = true;
		check();
		return () => {
			asking.current.mounted = false;
			check();
		};
	}, [check]);

	/** Queues a save and remembers what it will leave on the draft. */
	const enqueueSave = useCallback(
		(next: ComposeDraftSnapshot) => {
			if (opened.current?.payload && opened.current.payload !== JSON.stringify(next.payload)) opened.current = null;
			requested.request(next, autosaveKey(draftSaves.draftId, next));
			const done = draftSaves.enqueue(next);
			// Beside the save, not in front of it: whoever waits for it looks before another try queues the next one.
			void done.finally(check);
			return done;
		},
		[check, draftSaves, requested],
	);

	useEffect(() => {
		latest.current = snapshot;
		pausedNow.current = paused;
		if (snapshot && ready && opened.current && !opened.current.payload)
			opened.current.payload = JSON.stringify(snapshot.payload);
		// The composer shows the message it took over, so that is this composer's to keep now.
		if (snapshot && known.taken) {
			dropClosedMessage(known.taken);
			known.taken = null;
		}
		check();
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
	}, [check, draftSaves, enqueueSave, known, paused, ready, requested, snapshot]);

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

	/** Drops the debounced save that has not started; sending and deleting do not want it. */
	const cancelPendingSave = useCallback(() => {
		if (saveTimer.current) clearTimeout(saveTimer.current);
		pendingSave.current = null;
		givenUp.current = latest.current;
		known.createdId = null;
		followed.detach();
		check();
	}, [check, followed, known]);

	// Switching account or signing out in this tab saves the last words first, while they can still go out as theirs.
	useEffect(() => saveBeforeSwitch(saveAll), [saveAll]);

	// Closing the composer (or opening another draft) unmounts it; save what was typed in the last moment, and keep the
	// message until that has worked.
	useEffect(() => {
		return () => {
			if (hasLeftAccount(account)) return void flush();
			// Closed or not, a switch right after still waits for it.
			const forget = saveBeforeSwitch(saveAll);
			// The composer as it was when it closed, not as a later one is.
			const describe = described.current;
			const shown = uploads.rows.length;
			// Under review an assistant draft saves by itself.
			const keep = !!describe && !pausedNow.current && unstored();
			const saving = saveAll();
			if (!describe || !keep) return void saving.finally(forget);
			const key = crypto.randomUUID();
			const draftId = () => draftSaves.draftId ?? known.createdId ?? followed.draftId();
			let over = false;
			let stop: () => void = () => {};
			const stopped = new Promise<void>((resolve) => (stop = resolve));
			const closing: ClosingSave = {
				account,
				done: Promise.race([saving, stopped]).finally(() => (over = true)),
				settled: () => over,
				draftId,
				uploads,
				cancel() {
					// A draft that has an id is still waited for, so that nothing lands over what comes after it.
					const hasDraft = !!draftId();
					cancelPendingSave();
					if (!hasDraft) stop();
					void draftSaves.cancel();
				},
			};
			// Read when it is needed: a draft gets its id, and a file its place on the draft, after the composer closed.
			const kept = (state: { saving: boolean; gone?: boolean }): ClosedMessage => {
				const last = latest.current as ComposeDraftSnapshot;
				// A file stored by now is the draft's: kept as the composer's own, it would be stored a second time.
				const files: ComposeAttachment[] = withoutAttachmentIds(last.attachments, uploads.stored);
				const message = describe({ ...last, attachments: files }, draftId(), uploads.rows.slice(shown));
				return { ...message, ...state, gone: !!state.gone, key, closing };
			};
			keepClosedMessage(kept({ saving: true }));
			const track = (id: string) => trackClosingSave(id, closing);
			const id = draftId();
			if (id) track(id);
			known.learned = (learned) => {
				track(learned);
				const { draft } = kept({ saving: true });
				updateClosedMessage(key, { draftId: learned, draft });
			};
			// Words the server has answered for are stored; a file still on its way is waited for without saying anything.
			const limit = setTimeout(() => {
				const last = latest.current as ComposeDraftSnapshot;
				if (known.stored !== contentKey(draftId(), last)) updateClosedMessage(key, kept({ saving: false }));
			}, SAVE_LIMIT_MS);
			void saving
				.then((saved) => {
					if (saved || hasLeftAccount(account)) dropClosedMessage(key);
					else updateClosedMessage(key, kept({ saving: false, gone: known.gone }));
				})
				.finally(() => {
					clearTimeout(limit);
					forget();
				});
		};
	}, [account, cancelPendingSave, draftSaves, flush, followed, known, saveAll, unstored, uploads]);

	return {
		draftSaves,
		/** Composer files already stored on the draft, which a send must not upload again. */
		storedUploads: uploads.stored as ReadonlySet<string>,
		saveAll,
		/** Saves `next` now, whatever the composer shows, and says whether the draft then holds all of it. */
		save(next: ComposeDraftSnapshot): Promise<boolean> {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const late = new Promise<boolean>((resolve) => (timer = setTimeout(resolve, SAVE_LIMIT_MS, false)));
			const saved = enqueueSave(next).then(() => holds(next));
			return Promise.race([saved, late]).finally(() => clearTimeout(timer));
		},
		/**
		 * The message to open in place of the stored draft `draftId`, or `chosen` from its notice. Saves of this composer
		 * wait behind any still on their way for that message.
		 */
		takeIn(draftId: string | null | undefined, chosen?: ClosedMessage | null): ClosedMessage | null {
			const message = chosen ? (keptMessage(chosen.key) ?? chosen) : closedMessageFor(draftId);
			followed.follow(message?.closing ?? closingSaveFor(draftId));
			known.taken = message?.key ?? null;
			return message;
		},
		/**
		 * Before a send (with the composer's `files`) or a delete (without): neither needs the text an earlier composer is
		 * still saving, so no save here waits for it, and a draft it is still creating is deleted when it arrives. The
		 * id of the draft it left, when it has one.
		 */
		async leaveEarlier(files?: ComposeAttachment[]): Promise<string | null> {
			// The save still waiting is not wanted either, and must not get in line behind the earlier one.
			draftSaves.skip();
			followed.giveUp();
			const draftId = followed.draftId();
			if (!files || (!draftId && !draftSaves.draftId)) followed.cancel();
			else await followed.stored(files);
			return draftId;
		},
		/** A stored draft was put into the composer: until it is changed, closing it loses nothing. */
		markOpened() {
			opened.current = { payload: null };
		},
		/** The message is the composer's again after `cancelPendingSave`, with nothing sent or deleted. */
		takeUp() {
			givenUp.current = null;
			check();
		},
		cancelPendingSave,
	};
}
