"use client";

import { useEffect, type RefObject } from "react";
import type { EditorPictures } from "./composer-picture-types";

/** Reports the draft's pictures that fail to load in the editor, so their files are listed instead. */
export function usePictureLoading(editor: RefObject<HTMLElement | null>, pictures: EditorPictures | undefined) {
	useEffect(() => {
		const element = editor.current;
		if (!element || !pictures) return;
		const { files, onBroken } = pictures;
		// Load and error events do not bubble, so they are taken on the way down.
		function report(event: Event) {
			const image = event.target;
			if (!(image instanceof HTMLImageElement)) return;
			const file = files?.find(image.getAttribute("data-kite-cid") ?? "");
			if (file && image.getAttribute("src") === file.url) onBroken(file.id, event.type === "error");
		}
		element.addEventListener("error", report, true);
		element.addEventListener("load", report, true);
		return () => {
			element.removeEventListener("error", report, true);
			element.removeEventListener("load", report, true);
		};
	}, [editor, pictures]);
}
