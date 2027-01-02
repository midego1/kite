"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { DraftGoneError, fetchDraft } from "./utils";
import type { ComposeDraft } from "./types";
import { t } from "@/lib/i18n/translator";

type DraftLoadHandlers = {
	/** Reads the draft, when it is not the server's. */
	load?: () => Promise<ComposeDraft>;
	/** Puts the loaded draft into the composer. */
	apply: (draft: ComposeDraft) => void;
	/** The draft no longer exists: the composer goes on without it. */
	gone: (message: string) => void;
};

/**
 * Loads the draft a composer was opened for. A load that failed for any other reason than a draft that is gone leaves
 * it unloaded, so the composer stays closed for typing: an empty one would look like the draft, and what is typed there
 * would become a second one. `failure` says what went wrong until a `retry` has worked.
 */
export function useDraftLoad(draftId: string | null | undefined, handlers: DraftLoadHandlers) {
	const [loadedId, setLoadedId] = useState<string | null>(null);
	const [failed, setFailed] = useState<{ draftId: string; message: string } | null>(null);
	const [attempt, setAttempt] = useState(0);
	const latest = useRef(handlers);
	// Who waits for the try under way.
	const settled = useRef<(() => void) | null>(null);
	useEffect(() => {
		latest.current = handlers;
	});

	useEffect(() => {
		if (!draftId) return;
		let cancelled = false;
		(latest.current.load ?? (() => fetchDraft(draftId)))()
			.then((draft) => {
				if (cancelled) return;
				latest.current.apply(draft);
				setFailed(null);
				setLoadedId(draftId);
			})
			.catch((error) => {
				if (cancelled) return;
				const message = error instanceof Error ? error.message : t("Failed to load draft");
				if (!(error instanceof DraftGoneError)) return setFailed({ draftId, message });
				latest.current.gone(message);
				setFailed(null);
				setLoadedId(draftId);
			})
			.finally(() => {
				if (!cancelled) settled.current?.();
			});
		return () => {
			cancelled = true;
		};
	}, [attempt, draftId]);

	/** Asks again. The failure stays until the answer, which the promise resolves with. */
	const retry = useCallback(
		() =>
			new Promise<void>((resolve) => {
				settled.current = resolve;
				setAttempt((current) => current + 1);
			}),
		[],
	);

	return {
		waiting: !!draftId && loadedId !== draftId,
		failure: failed?.draftId === draftId ? (failed?.message ?? null) : null,
		retry,
	};
}
