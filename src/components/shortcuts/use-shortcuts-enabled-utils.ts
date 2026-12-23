import { authFetch } from "@/lib/auth/client";
import type { AuthMeResponse } from "@/lib/auth/me-client-types";
import { keepSavedShortcuts } from "@/lib/local-copy/kept-shortcuts";
import type { ShortcutsSettingsResponse } from "./types";

/**
 * The preference as the session names it. Keys act on mail, so they need an answer: without one (the user chose
 * "Continue anyway") they are off until a check succeeds, whatever the setting is. A session from the local copy starts
 * the page with its value, but once the check behind it `failed` that no longer counts either.
 */
export function storedShortcutsPreference(
	session: AuthMeResponse | null | undefined,
	failed: boolean,
): { enabled: boolean; error: string | null } {
	if (session && !(session.fromLocalCopy && failed)) {
		return { enabled: session.user.keyboardShortcutsEnabled, error: null };
	}
	return { enabled: false, error: failed ? "Failed to load shortcut settings" : null };
}

/** The session with the preference replaced; no session stays none. */
export function withShortcutsEnabled(
	session: AuthMeResponse | null | undefined,
	enabled: boolean,
): AuthMeResponse | null | undefined {
	return session ? { ...session, user: { ...session.user, keyboardShortcutsEnabled: enabled } } : session;
}

/**
 * Saves the preference, also for the next start from the local copy. That one is off while the request is out: a page
 * closed before the answer never learns what was saved, and keys that are off by mistake do no harm.
 */
export async function updateShortcutsEnabled(enabled: boolean): Promise<boolean> {
	keepSavedShortcuts(false);
	const response = await authFetch("/api/settings/shortcuts", {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ enabled }),
	});
	const data = (await response.json()) as ShortcutsSettingsResponse;
	if (!response.ok || typeof data.enabled !== "boolean") {
		throw new Error(typeof data.error === "string" ? data.error : "Failed to update shortcut settings");
	}
	keepSavedShortcuts(data.enabled);
	return data.enabled;
}
