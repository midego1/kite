import { authFetch } from "@/lib/auth/client";
import type { AuthMeResponse } from "@/lib/auth/me-client-types";
import type { ShortcutsSettingsResponse } from "./types";

/**
 * The preference as the session names it. The signed-in pages mount only once the session check has settled, so without
 * an answer the user chose "Continue anyway": the keys are on, their default, also while the check is tried again.
 */
export function storedShortcutsPreference(
	session: AuthMeResponse | null | undefined,
	failed: boolean,
): { enabled: boolean; error: string | null } {
	if (session) return { enabled: session.user.keyboardShortcutsEnabled, error: null };
	return { enabled: true, error: failed ? "Failed to load shortcut settings" : null };
}

/** The session with the preference replaced; no session stays none. */
export function withShortcutsEnabled(
	session: AuthMeResponse | null | undefined,
	enabled: boolean,
): AuthMeResponse | null | undefined {
	return session ? { ...session, user: { ...session.user, keyboardShortcutsEnabled: enabled } } : session;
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
