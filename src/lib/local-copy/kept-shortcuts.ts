import { localCopyUser, wipeLocalCopy } from "./local-copy";
import { LOCAL_COPY_SHORTCUTS_KEY } from "./local-copy-utils";

/**
 * The local copy's word on the "Keyboard shortcuts" setting. The session in IndexedDB is written a moment after its
 * answer, so a page closed right after a save would leave the old value there; this one is written at once, to
 * localStorage, and wins over the session a page starts from. It exists only once the setting was saved in this
 * browser with the copy on, and goes with the copy (`wipeLocalCopy`). A browser that refuses to write it loses the
 * copy instead.
 */

/** Session answers this soon after a save may have been asked for before it: they do not change the kept value. */
const SAVE_HOLDS_MS = 60_000;

type KeptShortcuts = { user: string; enabled: boolean; savedAt: number };

function readKept(user: string | null): KeptShortcuts | null {
	if (!user) return null;
	try {
		const kept = JSON.parse(localStorage.getItem(LOCAL_COPY_SHORTCUTS_KEY) ?? "null") as KeptShortcuts | null;
		return kept?.user === user ? kept : null;
	} catch {
		return null;
	}
}

function writeKept(kept: KeptShortcuts): void {
	try {
		localStorage.setItem(LOCAL_COPY_SHORTCUTS_KEY, JSON.stringify(kept));
	} catch {
		// Storage can refuse a write and still be read: an older value here, or the copied session, would then count
		// at the next start until its session check answers. The whole copy goes, so that start asks the server.
		// An "off" already kept stays: it turns nothing on, and it holds off a session another tab has already read
		// from the copy, or one asked for before this save and copied after the wipe.
		void wipeLocalCopy(false, readKept(kept.user)?.enabled === false);
	}
}

/**
 * Keeps a value as it is saved: off before the request leaves, whatever was chosen, then what the server saved. `user`
 * is `localCopyUser()` from when it left: a save that ends after an account switch is not the next user's.
 */
export function keepSavedShortcuts(user: string | null, enabled: boolean): void {
	if (user && localCopyUser() === user) writeKept({ user, enabled, savedAt: Date.now() });
}

/** The server's session answered `enabled` for `user`: a value kept here follows it (it may be changed elsewhere). */
export function followShortcuts(user: string, enabled: boolean): void {
	const kept = readKept(localCopyUser());
	if (kept?.user !== user || kept.enabled === enabled) return;
	const age = Date.now() - kept.savedAt;
	// A negative age is a clock that was set back: the kept moment says nothing then.
	if (age >= 0 && age < SAVE_HOLDS_MS) return;
	writeKept({ ...kept, enabled });
}

/** The value to start `user`'s page with: the one kept here, else the copied session's. */
export function startingShortcuts(user: string, copied: boolean): boolean {
	return readKept(user)?.enabled ?? copied;
}
