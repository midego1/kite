"use client";

import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { requestConfirmation } from "@/components/ui/confirm-dialog-utils";
import { t } from "@/lib/i18n/translator";
import { focusText, focusTextEnd } from "./compose-frame";
import type { LastingNotice } from "./compose-toast";
import { sayGone, type UnsavedDraft } from "./draft-save";
import { draftSeen } from "./draft-versions";
import type { ComposeAttachment, ComposeDraft, ComposeStoredAttachment } from "./types";
import type { useDraftAutosave } from "./use-draft-autosave";
import { DraftGoneError, fetchDraft } from "./utils";

type Composer = {
	/** Where the focus goes after a question: the next key belongs to the message. */
	formRef: RefObject<HTMLFormElement | null>;
	unsaved: UnsavedDraft | null;
	setUnsaved: Dispatch<SetStateAction<UnsavedDraft | null>>;
	draftId: string | null;
	storedAttachments: ComposeStoredAttachment[];
	/** The names of files that the message it was opened with had, and that are gone. */
	lost?: string[];
	autosave: ReturnType<typeof useDraftAutosave>;
	/** Shows the draft's version in place of what the composer holds. */
	showDraft: (draft: ComposeDraft) => void;
	/** Lists the files the draft holds now. */
	listFiles: (files: ComposeStoredAttachment[]) => void;
	/** The composer goes on without its draft: with `recovered` as files of its own, and without the pictures of `gone`. */
	leaveDraft: (recovered: ComposeAttachment[], gone: ComposeStoredAttachment[]) => void;
	reportError: (toast: { type: "error"; message: string }) => void;
};

/**
 * What the composer says while its draft does not hold what it shows, and what the person can do about it: try again,
 * choose between two versions, or go on in a new draft when this one is gone.
 */
export function useUnsavedNotice(composer: Composer): (LastingNotice | null)[] {
	const { unsaved, setUnsaved, draftId, autosave } = composer;
	const [lost, setLost] = useState<string[]>(composer.lost ?? []);
	/** Rises when the composer has gone on without its draft, which is saved once it shows that. */
	const [startedOver, setStartedOver] = useState(0);
	const latest = useRef(composer);
	useEffect(() => {
		latest.current = composer;
	});
	useEffect(() => {
		if (startedOver) void latest.current.autosave.saveShown();
	}, [startedOver]);
	/** Rises when the other version was put in the text, which lost the cursor. */
	const [replaced, setReplaced] = useState(0);
	useEffect(() => {
		if (replaced) focusTextEnd(latest.current.formRef.current);
	}, [replaced]);

	const returnFocus = () => focusText(composer.formRef.current);
	const namesOf = (files: ComposeStoredAttachment[]) => files.map((file) => file.filename);

	/** The draft as it is now; null when it could not be read, which has been said. */
	async function readDraft(id: string) {
		try {
			return await fetchDraft(id);
		} catch (error) {
			if (error instanceof DraftGoneError) sayGone({ setUnsaved });
			else composer.reportError({ type: "error", message: t("Failed to load draft") });
			return null;
		}
	}

	async function keepMine() {
		const version = autosave.otherVersion();
		if (!draftId || !version) return;
		const confirmed = await requestConfirmation({
			title: t("Keep what is in this window?"),
			description: t("It is saved over the other version, which is then gone for good."),
			confirmLabel: t("Keep mine"),
			returnFocus,
		});
		if (!confirmed) return;
		// The files were not part of the choice: what the draft holds now is what would be sent, so that is what is listed.
		const draft = await readDraft(draftId);
		if (!draft) return;
		draftSeen(draftId, version);
		autosave.setOtherVersion(null);
		const files = autosave.withoutRemoved(draft.attachments ?? []);
		const gone = latest.current.storedAttachments.filter((file) => !files.some(({ id }) => id === file.id));
		setLost(namesOf(gone));
		composer.listFiles(files);
		setUnsaved(null);
		await latest.current.autosave.saveShown();
	}

	async function showOther(): Promise<void> {
		if (!draftId) return;
		const confirmed = await requestConfirmation({
			title: t("Show the other version?"),
			description: t("What is only in this window, added files included, is then gone for good."),
			confirmLabel: t("Show the other one"),
			returnFocus,
		});
		if (!confirmed) return;
		const given = autosave.shown();
		const draft = await readDraft(draftId);
		if (!draft) return;
		// Something was written or added while the other version was read, which nobody gave up: asked again.
		if (autosave.shown() !== given) return showOther();
		autosave.setOtherVersion(null);
		draftSeen(draft.id, draft.version);
		composer.showDraft({ ...draft, attachments: autosave.withoutRemoved(draft.attachments ?? []) });
		autosave.markOpened();
		setUnsaved(null);
		setReplaced((count) => count + 1);
	}

	function saveAsNew() {
		const recovered: ComposeAttachment[] = [];
		const gone: ComposeStoredAttachment[] = [];
		for (const stored of composer.storedAttachments) {
			const file = autosave.originalOf(stored.id);
			if (file) recovered.push({ id: crypto.randomUUID(), file });
			else gone.push(stored);
		}
		autosave.startOver();
		composer.leaveDraft(recovered, gone);
		setLost(namesOf(gone));
		setUnsaved(null);
		setStartedOver((count) => count + 1);
	}

	const actions = {
		changed: [
			{ label: t("Keep mine"), run: keepMine },
			{ label: t("Show the other one"), run: showOther },
		],
		gone: [{ label: t("Save as a new draft"), run: saveAsNew }],
	};
	return [
		unsaved && {
			message: unsaved.message,
			retry: unsaved.again ? () => autosave.saveShown() : undefined,
			actions: unsaved.reason === "changed" || unsaved.reason === "gone" ? actions[unsaved.reason] : undefined,
		},
		lost.length
			? {
					message: t("These files no longer exist and are not in the draft: {names}", { names: lost.join(", ") }),
					dismiss: () => setLost([]),
				}
			: null,
	];
}
