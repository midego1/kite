import { authFetch } from "@/lib/auth/client";
import type { AuthMeResponse } from "@/lib/auth/me-client-types";
import { keepSavedShortcuts } from "@/lib/local-copy/kept-shortcuts";
import { localCopyUser } from "@/lib/local-copy/local-copy";
import type { ShortcutsSettingsResponse } from "./types";

/**
 * The preference as the session names it. Keys act on mail, so they need an answer: without one (the user chose
 * "Continue anyway") they are off until a check succeeds, whatever the setting is. A session from the local copy starts
 * the page with its value, but once the check behind it `failed` that no longer counts either. What was `chosen` on this
 * page wins over an answer from before the change, but does not stand in for one. Without an answer the setting is not
 * `known`, so no switch may show it or change it.
 */
export function storedShortcutsPreference(
	session: AuthMeResponse | null | undefined,
	failed: boolean,
	chosen: boolean | null = null,
): { enabled: boolean; turnedOff: boolean; known: boolean; error: string | null } {
	// Off by choice: only a session says so. No session (also during a sign-out) switches the keys off, not the choice.
	const turnedOff = session ? !(chosen ?? session.user.keyboardShortcutsEnabled) : false;
	if (session && !(session.fromLocalCopy && failed)) {
		return { enabled: !turnedOff, turnedOff, known: true, error: null };
	}
	return { enabled: false, turnedOff, known: false, error: failed ? "Failed to load shortcut settings" : null };
}

/** `user`'s session with the preference replaced; no session, or another user's, stays as it is. */
export function withShortcutsEnabled(
	session: AuthMeResponse | null | undefined,
	user: string | null,
	enabled: boolean,
): AuthMeResponse | null | undefined {
	return session && session.user.id === user
		? { ...session, user: { ...session.user, keyboardShortcutsEnabled: enabled } }
		: session;
}

/**
 * Saves the preference, also for the next start from the local copy. That one is off while the request is out: a page
 * closed before the answer never learns what was saved, and keys that are off by mistake do no harm.
 */
export async function updateShortcutsEnabled(enabled: boolean): Promise<boolean> {
	const user = localCopyUser();
	keepSavedShortcuts(user, false);
	const response = await authFetch("/api/settings/shortcuts", {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ enabled }),
	});
	const data = (await response.json()) as ShortcutsSettingsResponse;
	if (!response.ok || typeof data.enabled !== "boolean") {
		throw new Error(typeof data.error === "string" ? data.error : "Failed to update shortcut settings");
	}
	keepSavedShortcuts(user, data.enabled);
	return data.enabled;
}
