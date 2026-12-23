"use client";

import { useCallback, useState } from "react";
import { useAuthMe } from "@/hooks/use-auth-me";
import { storedShortcutsPreference, updateShortcutsEnabled } from "./use-shortcuts-enabled-utils";

/**
 * The signed-in account's keyboard shortcut preference, from the session answer every page starts with. It has no
 * request of its own: the keys would then stay off until that was answered, with the messages already on screen.
 */
export function useShortcutsEnabled() {
	const { data: session, status } = useAuthMe();
	const stored = storedShortcutsPreference(session, status === "error");
	// What was chosen here holds over a session answer from before the change; saving it refreshes the session
	// (`changesCurrentAccount`), which the next page reads.
	const [chosen, setChosen] = useState<boolean | null>(null);
	const [saveError, setSaveError] = useState<string | null>(null);

	const setEnabled = useCallback(
		async (next: boolean) => {
			setChosen(next);
			setSaveError(null);
			try {
				setChosen(await updateShortcutsEnabled(next));
			} catch (updateError) {
				setChosen(chosen);
				const message = updateError instanceof Error ? updateError.message : "Failed to update shortcut settings";
				setSaveError(message);
				throw new Error(message);
			}
		},
		[chosen],
	);

	return {
		enabled: chosen ?? stored.enabled,
		error: saveError ?? stored.error,
		isLoading: chosen === null && stored.isLoading,
		setEnabled,
	};
}
