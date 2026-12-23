import { authFetch } from "@/lib/auth/client";
import type { AuthMeResponse } from "@/lib/auth/me-client-types";
import type { ShortcutsSettingsResponse } from "./types";

/** The preference as the session names it. Without a session answer (the check failed) the keys are on, their default. */
export function storedShortcutsPreference(
	session: AuthMeResponse | null | undefined,
	failed: boolean,
): { enabled: boolean; isLoading: boolean; error: string | null } {
	if (session) return { enabled: session.user.keyboardShortcutsEnabled, isLoading: false, error: null };
	if (failed) return { enabled: true, isLoading: false, error: "Failed to load shortcut settings" };
	return { enabled: false, isLoading: true, error: null };
}

export async function updateShortcutsEnabled(enabled: boolean): Promise<boolean> {
	const response = await authFetch("/api/settings/shortcuts", {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ enabled }),
	});
	const data = (await response.json()) as ShortcutsSettingsResponse;
	if (!response.ok || typeof data.enabled !== "boolean") {
		throw new Error(typeof data.error === "string" ? data.error : "Failed to update shortcut settings");
	}
	return data.enabled;
}
