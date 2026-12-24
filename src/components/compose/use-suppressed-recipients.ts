"use client";

import { useEffect, useState } from "react";
import { AUTH_SESSION_CHANGED_EVENT, authFetch } from "@/lib/auth/client";
import { useSessionUserId } from "@/hooks/use-session-user-id";
import type { SuppressionReason } from "./suppressed-recipients-utils";

type Listed = ReadonlyMap<string, SuppressionReason>;

const NONE: Listed = new Map();
/** How long one answer serves every composer opened after it. */
const FRESH_MS = 60_000;
// One answer per account, and a generation that `forgetSuppressedRecipients` bumps so a request started before it
// is never cached or shared afterwards.
let generation = 0;
let cached: { user: string; at: number; listed: Listed } | null = null;
let inFlight: { user: string; generation: number; promise: Promise<Listed> } | null = null;

function loadListed(user: string): Promise<Listed> {
	if (cached?.user === user && Date.now() - cached.at < FRESH_MS) return Promise.resolve(cached.listed);
	if (inFlight?.user === user && inFlight.generation === generation) return inFlight.promise;
	const started = generation;
	const promise = authFetch("/api/suppressions")
		.then(async (response) => {
			const body = (await response.json()) as { suppressions?: { address: string; reason: SuppressionReason }[] };
			const listed: Listed = new Map((body.suppressions ?? []).map((entry) => [entry.address, entry.reason]));
			if (started === generation) cached = { user, at: Date.now(), listed };
			return listed;
		})
		// Without the list the composer only loses its warnings; the server still refuses the send.
		.catch(() => NONE)
		.finally(() => {
			if (inFlight?.promise === promise) inFlight = null;
		});
	inFlight = { user, generation: started, promise };
	return promise;
}

/**
 * The signed-in user's bounced and complained addresses, for the warnings on the composer's recipient chips: asked
 * for once the composer has a recipient, then shared by every composer of that account for a minute.
 */
export function useSuppressedRecipients(hasRecipients: boolean): Listed {
	const user = useSessionUserId();
	const [state, setState] = useState<{ user: string | null; listed: Listed }>(() => ({
		user,
		listed: user && cached?.user === user ? cached.listed : NONE,
	}));
	useEffect(() => {
		if (!hasRecipients || !user) return;
		let live = true;
		void loadListed(user).then((listed) => {
			if (live) setState({ user, listed });
		});
		return () => {
			live = false;
		};
	}, [hasRecipients, user]);
	// Another account's answer is never shown, not even for the moment before this account's arrives.
	return state.user === user ? state.listed : NONE;
}

/** Drops the shared answer, so the next composer asks again (after an address was removed in Settings). */
export function forgetSuppressedRecipients() {
	generation += 1;
	cached = null;
}

// A request of an account this tab leaves is never answered (authFetch), so nobody may join it later.
if (typeof window !== "undefined") {
	window.addEventListener(AUTH_SESSION_CHANGED_EVENT, () => {
		inFlight = null;
		forgetSuppressedRecipients();
	});
}
