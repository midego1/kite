"use client";

import { useCallback, useMemo, useState } from "react";
import { listedAttachments } from "./compose-attachment-utils";
import { composerPictures, picturesInText, withoutGonePictures, withoutPicture } from "./composer-picture-utils";
import type { EditorPictures } from "./composer-picture-types";
import type { ComposeStoredAttachment } from "./types";

const NONE: ReadonlySet<string> = new Set();

/**
 * The draft's stored files as the composer shows them: the pictures in the text, and in the list every file the text
 * does not show. `files` is all of them, inline ones included.
 */
export function useComposePictures({
	draftId,
	files,
	html,
}: {
	draftId: string | null;
	files: ComposeStoredAttachment[];
	/** The editable body; the folded quote is not counted, so its pictures stay listed. */
	html: string;
}) {
	const [broken, setBroken] = useState<ReadonlySet<string>>(NONE);
	// Kept apart from `broken`: a browser may still draw a lost file from its cache.
	const [lost, setLost] = useState<ReadonlySet<string>>(NONE);
	const [removed, setRemoved] = useState<{ draftId: string | null; ids: ReadonlySet<string> }>({
		draftId: null,
		ids: NONE,
	});
	const pictures = useMemo(() => composerPictures(draftId, files), [draftId, files]);
	const gone = removed.draftId === draftId ? removed.ids : NONE;

	const setPictureBroken = useCallback((fileId: string, failed: boolean) => {
		setBroken((current) => {
			if (current.has(fileId) === failed) return current;
			const next = new Set(current);
			if (failed) next.add(fileId);
			else next.delete(fileId);
			return next;
		});
	}, []);

	const editor = useMemo<EditorPictures>(
		() => ({ files: pictures, gone, onBroken: setPictureBroken }),
		[pictures, gone, setPictureBroken],
	);
	const listed = useMemo(
		() => listedAttachments(files, picturesInText(html, pictures, new Set([...broken, ...lost]))),
		[files, html, pictures, broken, lost],
	);

	/** A refused send names files that are gone: they are listed, so that they can be removed. */
	const markLost = (fileIds: readonly string[]) => setLost(new Set(fileIds));

	/** Call when a file was removed from the draft; returns what takes its pictures out of the HTML. */
	const forget = (file: ComposeStoredAttachment) => {
		const contentId = file.contentId?.replace(/^<|>$/g, "").trim();
		// From the latest state: a second file can be removed before the first removal has come back.
		if (contentId)
			setRemoved((current) => ({
				draftId,
				ids: new Set([...(current.draftId === draftId ? current.ids : []), contentId]),
			}));
		return (value: string) => withoutPicture(value, pictures, file.id);
	};

	/** HTML that names the draft's files, put in after some of them were removed. */
	const withoutRemoved = (value: string) => withoutGonePictures(value, pictures, gone);

	return { editor, listed, forget, markLost, withoutRemoved };
}
