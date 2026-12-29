"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { DraftGoneError, fetchDraft } from "./utils";
import type { ComposeDraft } from "./types";
import { t } from "@/lib/i18n/translator";

type DraftLoadHandlers = {
	/** Puts the loaded draft into the composer. */
	apply: (draft: ComposeDraft) => void;
	/** The draft no longer exists: the composer goes on without it. */
	gone: (message: string) => void;
};

/**
 * Loads the draft a composer was opened for. A load that failed for any other reason than a draft that is gone leaves
 * it unloaded, so the composer stays closed for typing: an empty one would look like the draft, and what is typed there
 * would become a second one. `failure` says what went wrong until `retry` has asked again.
 */
export function useDraftLoad(draftId: string | null | undefined, handlers: DraftLoadHandlers) {
	const [loadedId, setLoadedId] = useState<string | null>(null);
	const [failed, setFailed] = useState<{ draftId: string; message: string } | null>(null);
	const [attempt, setAttempt] = useState(0);
	const latest = useRef(handlers);
	useEffect(() => {
		latest.current = handlers;
	});

	useEffect(() => {
		if (!draftId) return;
		let cancelled = false;
		fetchDraft(draftId)
			.then((draft) => {
				if (cancelled) return;
				latest.current.apply(draft);
				setLoadedId(draftId);
			})
			.catch((error) => {
				if (cancelled) return;
				const message = error instanceof Error ? error.message : t("Failed to load draft");
				if (!(error instanceof DraftGoneError)) return setFailed({ draftId, message });
				latest.current.gone(message);
				setLoadedId(draftId);
			});
		return () => {
			cancelled = true;
		};
	}, [attempt, draftId]);

	const retry = useCallback(() => {
		setFailed(null);
		setAttempt((current) => current + 1);
	}, []);

	return {
		waiting: !!draftId && loadedId !== draftId,
		failure: failed?.draftId === draftId ? (failed?.message ?? null) : null,
		retry,
	};
}
