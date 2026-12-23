import { isAppPath } from "@/components/inbox-design-utils";
import { landingPathForOtherAccount, recentReloads, TOO_MANY_RELOADS } from "./tab-account-utils";
import type { TabAccountState } from "./tab-account-types";

/**
 * The account this tab shows. The session cookie belongs to the whole browser, so another tab can change it under a
 * page that is running: signing in, switching or signing out. The tab remembers the user its first answers were given
 * for, and once the browser's session is somebody else's it asks the server for nothing more and loads itself again,
 * so one account's mail is never drawn, or acted on, under the other's name.
 *
 * A tab with unfinished work (an open composer, text typed into a field, an upload, an Undo still offered) is not
 * reloaded: it stays as it is behind a notice (account-changed-notice.tsx), its requests wait or are refused, and it
 * goes on once its own account is signed in again, or loads the other account when the work is gone or given up.
 *
 * What tells the tab: the session key another tab writes to localStorage (at once, also in the background), and any
 * answer in which the server names another user (client.ts), for a switch that never wrote the key.
 */

/** Who the browser says is signed in: a user id (auth/client.ts writes it). */
export const SESSION_STORAGE_KEY = "kite-session-user";
/** Stands for a session from before the id was kept: it names nobody. */
export const LEGACY_SESSION_KEY = "legacy-session";
const RELOADS_KEY = "kite-account-reloads";
/** While the tab waits: how often it looks whether its work or its last writes are done. */
const RECHECK_MS = 500;
/** A write still on its way for the old account gets this long before the page goes. */
const WRITES_WAIT_MS = 15_000;

let tabUser: string | null = null;
/** The key has named this tab's user, so a key that is gone means a sign-out and not a browser without storage. */
let keyAgreed = false;
/** The server said the session is another user's, whatever the key says. */
let disproved = false;
let state: TabAccountState = "same";
let movedAt = 0;
let timer: ReturnType<typeof setInterval> | null = null;
let writesInFlight = 0;
let unfinished = 0;
const typedInto = new Set<HTMLElement>();
const listeners = new Set<() => void>();
let waiters: (() => void)[] = [];

function sessionKey(): string | null | undefined {
	try {
		return localStorage.getItem(SESSION_STORAGE_KEY);
	} catch {
		return undefined;
	}
}

/** The user whose account this tab shows, or null before the server named one and while nobody is signed in. */
export function tabAccount(): string | null {
	return tabUser;
}

/** Public and sign-in pages show no account's mail, so a change of account means nothing to them. */
function isOnAppPage(): boolean {
	return typeof window !== "undefined" && isAppPath(window.location?.pathname ?? "");
}

/** Whether the browser's session is no longer the one this tab shows. */
export function hasAccountMoved(): boolean {
	if (tabUser === null || !isOnAppPage()) return false;
	if (disproved) return true;
	const key = sessionKey();
	if (key === tabUser) {
		keyAgreed = true;
		return false;
	}
	if (key === undefined || key === LEGACY_SESSION_KEY) return false;
	return key !== null || keyAgreed;
}

function setState(next: TabAccountState): void {
	if (state === next) return;
	state = next;
	for (const listener of listeners) listener();
}

/** This tab shows `user` from now on: it signed in or switched itself, or its first answer named them. */
export function settleTabAccount(user: string | null): void {
	tabUser = user;
	disproved = false;
	keyAgreed = user !== null && sessionKey() === user;
	checkTabAccount();
}

/** The server answered for `named`, another user than this tab's, or for nobody. */
export function disproveTabAccount(named: string | null = null): void {
	if (!isOnAppPage()) return settleTabAccount(named);
	disproved = true;
	checkTabAccount();
}

function hasText(field: HTMLElement): boolean {
	const text = "value" in field ? String(field.value) : (field.textContent ?? "");
	return text.trim() !== "";
}

/** Whether a message is being written here or an upload runs: worth staying for even when the session has ended. */
export function hasOpenMessageOrUpload(): boolean {
	return unfinished > 0 || (typeof document !== "undefined" && !!document.querySelector?.("[data-compose-sheet]"));
}

/** Whether a reload would lose something the person has not finished here, text typed into any field included. */
function hasUnfinishedWork(): boolean {
	if (hasOpenMessageOrUpload()) return true;
	for (const field of typedInto) {
		if (!field.isConnected) typedInto.delete(field);
		else if (hasText(field)) return true;
	}
	return false;
}

/** Marks work a reload would cut off (an upload, an Undo still offered) until the returned function is called. */
export function beginUnfinishedWork(): () => void {
	unfinished += 1;
	let open = true;
	return () => {
		if (open) unfinished -= 1;
		open = false;
	};
}

/** Counts a write until it is answered, so a reload never cuts it off. */
export async function trackWrite<T>(write: Promise<T>): Promise<T> {
	writesInFlight += 1;
	try {
		return await write;
	} finally {
		writesInFlight -= 1;
	}
}

/** Remembers this reload; false when the tab reloaded for this reason several times just now, which must not go on. */
function mayReload(): boolean {
	try {
		const reloads = recentReloads(sessionStorage.getItem(RELOADS_KEY), Date.now());
		if (reloads.length >= TOO_MANY_RELOADS) return false;
		sessionStorage.setItem(RELOADS_KEY, JSON.stringify([...reloads, Date.now()]));
		return true;
	} catch {
		// Nothing can be counted, so nothing reloads by itself: the notice offers it.
		return false;
	}
}

/** Loads the account that is signed in now, giving up whatever is unfinished here. */
export function loadSignedInAccount(): void {
	setState("leaving");
	if (timer !== null) clearInterval(timer);
	timer = null;
	const { pathname, search } = window.location;
	// Signed out: the same address, whose guard goes to sign-in. Another account cannot open this one's messages.
	const target = sessionKey() ? landingPathForOtherAccount(pathname) : pathname + search;
	if (target === pathname + search) window.location.reload();
	else window.location.replace(target);
}

/** Compares this tab with the browser's session and does what follows from it. */
export function checkTabAccount(): void {
	if (!hasAccountMoved()) {
		if (timer !== null) clearInterval(timer);
		timer = null;
		setState("same");
		const waiting = waiters;
		waiters = [];
		for (const resume of waiting) resume();
		return;
	}
	if (state === "leaving") return;
	if (state === "same") movedAt = Date.now();
	timer ??= setInterval(checkTabAccount, RECHECK_MS);
	if (hasUnfinishedWork()) return setState("held");
	if (writesInFlight > 0 && Date.now() - movedAt < WRITES_WAIT_MS) return setState("waiting");
	if (state !== "stuck" && mayReload()) loadSignedInAccount();
	else setState("stuck");
}

/** Resolves once this tab's account is the browser's (again); a tab that leaves for another account never gets there. */
export function untilSameAccount(signal?: AbortSignal | null): Promise<void> {
	if (!hasAccountMoved()) return Promise.resolve();
	checkTabAccount();
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const onAbort = () => reject(signal?.reason);
		signal?.addEventListener("abort", onAbort, { once: true });
		waiters.push(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		});
	});
}

/** For `useSyncExternalStore`. */
export function subscribeToTabAccount(onChange: () => void): () => void {
	listeners.add(onChange);
	return () => listeners.delete(onChange);
}

export function tabAccountState(): TabAccountState {
	return state;
}

const TYPED_FIELD = "textarea, [contenteditable], input";
/** Searches, passwords and choices are no work; a combobox's text only filters its list. */
const NOT_WORK =
	'[data-search-field], [role="combobox"], [type="search"], [type="password"], [type="checkbox"], [type="radio"], [type="range"]';

function noteTyping(event: Event): void {
	const field = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>(TYPED_FIELD) : null;
	if (!field || field.matches(NOT_WORK)) return;
	for (const known of typedInto) if (!known.isConnected) typedInto.delete(known);
	typedInto.add(field);
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
	window.addEventListener?.("storage", (event) => {
		if (event.key !== SESSION_STORAGE_KEY && event.key !== null) return;
		// A tab only writes the key after the server confirmed the session, so it outweighs an earlier answer.
		if (sessionKey() === tabUser) disproved = false;
		checkTabAccount();
	});
	// A page kept in the back-forward cache or frozen in the background may have missed the event.
	window.addEventListener?.("pageshow", checkTabAccount);
	document.addEventListener?.("visibilitychange", checkTabAccount);
	document.addEventListener?.("input", noteTyping, { capture: true, passive: true });
}
