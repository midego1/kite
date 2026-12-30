import type { Dispatch, SetStateAction } from "react";
import type { ClosingSave, DraftUploads } from "./closed-message-types";
import { withoutAttachmentIds } from "./draft-autosave-utils";
import type { ComposeAttachment, ComposeStoredAttachment } from "./types";

type FileSetters = {
	setAttachments: Dispatch<SetStateAction<ComposeAttachment[]>>;
	setStoredAttachments: Dispatch<SetStateAction<ComposeStoredAttachment[]>>;
};

/**
 * What a composer owes to the one that closed on the same message with a save still on its way: its own saves wait behind
 * that one, so older words never land over newer ones, and it learns the draft and the files that one stored.
 */
export function createFollowedSave(uploads: DraftUploads, setters: FileSetters) {
	let earlier: ClosingSave | null = null;
	/** Its draft is this composer's too, until the composer is emptied (`detach`). */
	let attached = false;
	let letGo: () => void = () => {};
	let givenUp = newSignal();

	function newSignal() {
		return new Promise<void>((resolve) => (letGo = resolve));
	}

	/** Takes over which files the earlier composer stored, so none is stored or sent a second time. */
	function adopt(save: ClosingSave) {
		if (save !== earlier) return;
		const { tried, stored, rows } = save.uploads;
		for (const id of tried) uploads.tried.add(id);
		for (const id of stored) uploads.stored.add(id);
		const fresh = rows.filter((row) => !uploads.rows.some((known) => known.id === row.id));
		if (!fresh.length) return;
		uploads.rows.push(...fresh);
		setters.setAttachments((current) => withoutAttachmentIds(current, stored));
		setters.setStoredAttachments((current) => [
			...current,
			...fresh.filter((row) => !current.some((file) => file.id === row.id)),
		]);
	}

	return {
		follow(save: ClosingSave | null) {
			earlier = save;
			attached = !!save;
			if (save && !save.settled()) void save.done.then(() => adopt(save));
		},
		draftId: () => (attached ? (earlier?.draftId() ?? null) : null),
		/** Resolves when a save here may go out; false when the composer gave up waiting for that (`giveUp`). */
		async turn(): Promise<boolean> {
			const save = earlier;
			if (!save) return true;
			const signal = givenUp;
			if (!save.settled()) await Promise.race([save.done, signal]);
			if (signal !== givenUp) return false;
			adopt(save);
			return true;
		},
		/** A send or a delete needs no earlier text, so no save waiting here goes out. */
		giveUp() {
			letGo();
			givenUp = newSignal();
		},
		/** Resolves once none of `files` is still being stored by the earlier composer. */
		async stored(files: ComposeAttachment[]) {
			const save = earlier;
			if (!save || !files.some((file) => save.uploads.tried.has(file.id))) return;
			if (!save.settled()) await save.done;
			adopt(save);
		},
		cancel() {
			earlier?.cancel();
		},
		detach() {
			attached = false;
		},
	};
}
