"use client";

import { useCallback, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useAuthMe } from "@/hooks/use-auth-me";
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
	const stored = storedShortcutsPreference(session, status === "error" || failureCount > 0);
	// What was chosen here holds over a session answer from before the change.
	const [chosen, setChosen] = useState<boolean | null>(null);
	const [saveError, setSaveError] = useState<string | null>(null);

	const setEnabled = useCallback(
		async (next: boolean) => {
			setChosen(next);
			setSaveError(null);
			try {
				const saved = await updateShortcutsEnabled(next);
				setChosen(saved);
				// The next page reads the session from the cache. Saving also asks for a fresh one (`changesCurrentAccount`),
				// but that request may fail.
				queryClient.setQueryData<AuthMeResponse | null>(AUTH_ME_QUERY_KEY, (current) =>
					withShortcutsEnabled(current, saved),
				);
			} catch (updateError) {
				setChosen(chosen);
				const message = updateError instanceof Error ? updateError.message : "Failed to update shortcut settings";
				setSaveError(message);
				throw new Error(message);
			}
		},
		[chosen, queryClient],
	);

	return {
		enabled: chosen ?? stored.enabled,
		error: saveError ?? stored.error,
		setEnabled,
	};
}
