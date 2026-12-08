"use client";

import { useEffect, useState } from "react";
import { authFetch } from "@/lib/auth/client";
import type { SuppressionReason } from "./suppressed-recipients-utils";

type Listed = ReadonlyMap<string, SuppressionReason>;

/** How long one answer serves every composer opened after it. */
const FRESH_MS = 60_000;
let cached: { at: number; listed: Listed } | null = null;
let inFlight: Promise<Listed> | null = null;

function loadListed(): Promise<Listed> {
	if (cached && Date.now() - cached.at < FRESH_MS) return Promise.resolve(cached.listed);
	inFlight ??= authFetch("/api/suppressions")
		.then(async (response) => {
			const body = (await response.json()) as { suppressions?: { address: string; reason: SuppressionReason }[] };
			const listed: Listed = new Map((body.suppressions ?? []).map((entry) => [entry.address, entry.reason]));
			cached = { at: Date.now(), listed };
			return listed;
		})
		// Without the list the composer only loses its warnings; the server still refuses the send.
		.catch(() => new Map<string, SuppressionReason>())
		.finally(() => {
			inFlight = null;
		});
	return inFlight;
}

/**
 * The user's bounced and complained addresses, for the warnings on the composer's recipient chips: asked for once
 * the composer has a recipient, then shared by every composer for a minute.
 */
export function useSuppressedRecipients(hasRecipients: boolean): Listed {
	const [listed, setListed] = useState<Listed>(() => cached?.listed ?? new Map());
	useEffect(() => {
		if (!hasRecipients) return;
		let live = true;
		void loadListed().then((next) => {
			if (live) setListed(next);
		});
		return () => {
			live = false;
		};
	}, [hasRecipients]);
	return listed;
}

/** Drops the shared answer, so the next composer asks again (after an address was removed in Settings). */
export function forgetSuppressedRecipients() {
	cached = null;
}
