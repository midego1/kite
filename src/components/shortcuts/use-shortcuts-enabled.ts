"use client";

import { useCallback, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAuthMe } from "@/hooks/use-auth-me";
import { getClientSessionKey } from "@/lib/auth/client";
import { AUTH_ME_QUERY_KEY } from "@/lib/auth/me-client";
import type { AuthMeResponse } from "@/lib/auth/me-client-types";
import { storedShortcutsPreference, updateShortcutsEnabled, withShortcutsEnabled } from "./use-shortcuts-enabled-utils";

/**
 * The signed-in account's keyboard shortcut preference, from the session answer every page starts with. It has no
 * request of its own: the keys would then stay off until that was answered, with the messages already on screen.
 */
export function useShortcutsEnabled() {
	const queryClient = useQueryClient();
	const { data: session, status, failureCount } = useAuthMe();
	// A check that failed once counts as failed while it is tried again.
	const failed = status === "error" || failureCount > 0;
	// This hook outlives an account switch, so a choice counts only for the account that made it.
	const userId = session?.user.id ?? null;
	const [choice, setChoice] = useState<{ user: string | null; enabled: boolean } | null>(null);
	const chosen = choice && choice.user === userId ? choice.enabled : null;
	const stored = storedShortcutsPreference(session, failed, chosen);
	const [saveError, setSaveError] = useState<string | null>(null);

	const setEnabled = useCallback(
		async (next: boolean) => {
			const user = userId ?? getClientSessionKey();
			setChoice({ user, enabled: next });
			setSaveError(null);
			try {
				const saved = await updateShortcutsEnabled(next);
				setChoice({ user, enabled: saved });
				// The next page reads the session from the cache. Saving also asks for a fresh one (`changesCurrentAccount`),
				// but that request may fail.
				queryClient.setQueryData<AuthMeResponse | null>(AUTH_ME_QUERY_KEY, (current) =>
					withShortcutsEnabled(current, user, saved),
				);
			} catch (updateError) {
				setChoice(choice);
				const message = updateError instanceof Error ? updateError.message : "Failed to update shortcut settings";
				setSaveError(message);
				throw new Error(message);
			}
		},
		[choice, queryClient, userId],
	);

	return {
		enabled: stored.enabled,
		turnedOff: stored.turnedOff,
		known: stored.known,
		error: saveError ?? stored.error,
		setEnabled,
	};
}
