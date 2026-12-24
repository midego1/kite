import { isAppPath } from "@/components/inbox-design-utils";
import { landingPathForOtherAccount, recentReloads, savedTexts, TOO_MANY_RELOADS } from "./tab-account-utils";
import type { TabAccountState, TabAccountView } from "./tab-account-types";

/**
 * The account this tab shows. The session cookie belongs to the whole browser, so another tab can change it under a
 * page that is running: signing in, switching or signing out. The tab remembers the user its first answers were given
 * for, and once the browser's session is somebody else's it asks the server for nothing more and loads itself again,
 * so one account's mail is never drawn, or acted on, under the other's name.
 *
 * A tab with unfinished work (an open composer, text typed into a field and not saved, an upload, an Undo still
 * offered) is not reloaded: it stays as it is under a cover (account-changed-notice.tsx), its requests wait or are
 * refused, and it goes on once its own account is signed in again, or loads the other account when the work is gone
 * or given up.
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
/** A page still here this long after it was told to load again offers its way out: it was kept, stopped, or loads slowly. */
const LEAVE_WAIT_MS = 5_000;

let tabUser: string | null = null;
/** This tab signed out, or found its session ended, and nobody signed in here since. */
let signedOutHere = false;
/** The sign-outs this tab is doing now: a second press can start one while the first is still out. */
const signOuts = new Set<Promise<unknown>>();
/** The key has named this tab's user, so a key that is gone means a sign-out and not a browser without storage. */
let keyAgreed = false;
/** The server said the session is another user's, whatever the key says. */
let disproved = false;
/** The page was drawn from mail kept in this browser and the server has not confirmed yet whose session it is. */
let provisional = false;
let view: TabAccountView = { state: "same", signedOut: false, heldSend: false };
let movedAt = 0;
let timer: ReturnType<typeof setInterval> | null = null;
/** The address the tab gave up for another account. */
let leftPath: string | null = null;
let leaveTimer: ReturnType<typeof setTimeout> | null = null;
/** The page asked "Leave site?" and is still here, so something in it is unfinished and only the person can give it up. */
let stayed = false;
/** Something in the page asked the browser to put that question. */
let asked = false;
let writesInFlight = 0;
/** Uploads, waiting saves and offered Undos; true for a message that still goes out by itself. */
const work = new Map<symbol, boolean>();
const typedInto = new Set<HTMLElement>();
const listeners = new Set<() => void>();
let waiters: (() => void)[] = [];

function state(): TabAccountState {
	return view.state;
}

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
export function isOnAppPage(): boolean {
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
	const heldSend = next !== "same" && [...work.values()].includes(true);
	const signedOut = next !== "same" && sessionKey() === null;
	if (view.state === next && view.heldSend === heldSend && view.signedOut === signedOut) return;
	view = { state: next, signedOut, heldSend };
	for (const listener of listeners) listener();
}

/** This tab shows `user` from now on: it signed in or switched itself, or its first answer named them. */
export function settleTabAccount(user: string | null): void {
	if (tabUser !== null && tabUser !== user) {
		// What still waits was asked for the account that is gone: it is never sent as this one.
		waiters = [];
		work.clear();
		lastSaves.clear();
	}
	tabUser = user;
	signedOutHere = false;
	disproved = false;
	provisional = false;
	keyAgreed = user !== null && sessionKey() === user;
	checkTabAccount();
}

/** This page starts from mail kept in this browser for `user`: it is theirs until the server's first word. */
export function startAsKeptAccount(user: string): void {
	if (tabUser !== null) return;
	settleTabAccount(user);
	provisional = true;
}

/** Whether a page that has only shown what this browser kept can start over in place, instead of loading again. */
export function canStartOver(): boolean {
	return provisional && isOnAppPage() && !hasUnfinishedWork();
}

/** The server named this tab's own user again. */
export function agreeTabAccount(): void {
	provisional = false;
	disproved = false;
	checkTabAccount();
}

/** Whether the server itself said that the session is no longer this tab's. */
export function isTabAccountDisproved(): boolean {
	return disproved;
}

/** The server answered for `named`, another user than this tab's, or for nobody. */
export function disproveTabAccount(named: string | null = null): void {
	if (!isOnAppPage()) return settleTabAccount(named);
	disproved = true;
	checkTabAccount();
}

function textOf(field: HTMLElement): string {
	return ("value" in field ? String(field.value) : (field.textContent ?? "")).trim();
}

/** Whether a message is being written here, or an upload or a save is not done: worth staying for even when the session has ended. */
export function hasOpenMessageOrUpload(): boolean {
	return work.size > 0 || (typeof document !== "undefined" && !!document.querySelector?.("[data-compose-sheet]"));
}

/** Whether a reload would lose something the person has not finished here, unsaved text in any field included. */
function hasUnfinishedWork(): boolean {
	if (stayed || hasOpenMessageOrUpload()) return true;
	for (const field of typedInto) {
		if (!field.isConnected) typedInto.delete(field);
		else if (textOf(field) !== "") return true;
	}
	return false;
}

/** A write with `body` succeeded: a field that still holds a text it saved is no unfinished work any more. */
export function forgetSavedText(body: BodyInit | null | undefined): void {
	if (typedInto.size === 0) return;
	const saved = savedTexts(body);
	for (const field of typedInto) if (saved.has(textOf(field))) typedInto.delete(field);
}

/**
 * Marks work a reload would cut off (an upload, a save that waits) until the returned function is called.
 * `goesOutByItself` is for a message in its undo window, which is sent whatever this tab does.
 */
export function beginUnfinishedWork(goesOutByItself = false): () => void {
	const key = Symbol();
	work.set(key, goesOutByItself);
	return () => {
		work.delete(key);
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
	forgetLeaving();
	leaveTimer = setTimeout(() => {
		leaveTimer = null;
		if (state() !== "leaving") return;
		if (!asked) return setState("slow");
		stayed = true;
		setState("held");
		checkTabAccount();
	}, LEAVE_WAIT_MS);
	window.addEventListener("beforeunload", noteQuestion);
	const { pathname, search } = window.location;
	// Signed out: the same address, whose guard goes to sign-in. Another account cannot open this one's messages.
	const target = sessionKey() ? landingPathForOtherAccount(pathname) : pathname + search;
	if (target === pathname + search) window.location.reload();
	else window.location.replace(target);
}

function noteQuestion(event: Event): void {
	asked = event.defaultPrevented;
}

/** Saves that wait a moment before they go out, such as the last words typed in a message; each says whether it is safe. */
const lastSaves = new Set<() => Promise<boolean>>();
/** A switch waits this long at most for them. */
const LAST_SAVES_WAIT_MS = 3_000;

/** `save` is called, and waited for, before this tab takes another account itself; until the returned function is. */
export function saveBeforeSwitch(save: () => Promise<boolean>): () => void {
	lastSaves.add(save);
	return () => {
		lastSaves.delete(save);
	};
}

/**
 * Sends what was waiting while the browser's session is still this tab's: afterwards it could only go out as the other
 * account. False when something is not known to be saved in time.
 */
async function finishLastSaves(): Promise<boolean> {
	if (lastSaves.size === 0 || hasAccountMoved()) return true;
	let limit: ReturnType<typeof setTimeout> | undefined;
	const saved = await Promise.race([
		Promise.all([...lastSaves].map((save) => save().catch(() => false))).then((all) => all.every(Boolean)),
		new Promise<boolean>((resolve) => (limit = setTimeout(() => resolve(false), LAST_SAVES_WAIT_MS))),
	]);
	clearTimeout(limit);
	return saved;
}

/** Takes no input until the returned function is called, so nothing is typed after it was saved for the last time. */
function holdPage(): () => void {
	if (lastSaves.size === 0) return () => {};
	const focused = document.activeElement;
	document.body.inert = true;
	return () => {
		document.body.inert = false;
		if (focused instanceof HTMLElement && focused.isConnected) focused.focus();
	};
}

/**
 * Changes the browser's account with `leave`, which is told whether what was still being written is saved. The page
 * takes no input until `leave` is done, so whatever `leave` asks the server needs a time limit (ACCOUNT_REQUEST_LIMIT_MS).
 * A page under the notice takes none anyway, and holding it would hold the notice's own buttons.
 */
export async function leaveAccount<T>(leave: (saved: boolean) => Promise<T>): Promise<T> {
	const release = hasAccountMoved() ? () => {} : holdPage();
	try {
		return await leave(await finishLastSaves());
	} finally {
		release();
	}
}

/** This tab signed out, or found that its session ended. */
export function signOutTabAccount(): void {
	settleTabAccount(null);
	signedOutHere = true;
}

/**
 * Whether this tab is on its way to sign-in, or there: it signed out or its session ended. What its page still asks for
 * can only be refused, and that refusal says nothing new.
 */
export function hasSignedOut(): boolean {
	return signedOutHere;
}

/** Marks `work` as this tab's sign-out until it is done, whatever comes of it. */
export async function trackSignOut<T>(work: Promise<T>): Promise<T> {
	signOuts.add(work);
	try {
		return await work;
	} finally {
		signOuts.delete(work);
	}
}

/**
 * Resolves once every sign-out on its way is done: the server may refuse everything else before it answers that.
 * Rejects when `signal`, of the request that waits, is aborted first; the sign-out itself goes on.
 */
export async function signOutDone(signal?: AbortSignal | null): Promise<void> {
	while (signOuts.size > 0) {
		await new Promise<void>((resolve, reject) => {
			if (signal?.aborted) return reject(signal.reason);
			const onAbort = () => reject(signal?.reason);
			signal?.addEventListener("abort", onAbort, { once: true });
			void Promise.allSettled(signOuts).then(() => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			});
		});
	}
}

/** Whether this tab took another account than `account`, the one it showed when a piece of work began. */
export function hasLeftAccount(account: string | null): boolean {
	return account !== null && account !== tabUser;
}

/** The page did not go, or came back as it was: it decides afresh. */
function forgetLeaving(): void {
	if (leaveTimer !== null) clearTimeout(leaveTimer);
	leaveTimer = null;
	asked = false;
	window.removeEventListener?.("beforeunload", noteQuestion);
	stayed = false;
}

/** For a page that starts over in place as another account: its address no longer names what was the old one's. */
export function leaveOldAddress(): void {
	const { pathname, search } = window.location;
	const target = landingPathForOtherAccount(pathname);
	if (target === pathname + search) return;
	leftPath = pathname;
	window.history.replaceState(null, "", target);
}

/**
 * Whether `pathname`, as the router tells it, is the address `leaveOldAddress` gave up: right after a page load the
 * router goes on naming the old one for a moment, and a page mounted meanwhile would ask for the old account's message.
 */
export function isLeftAddress(pathname: string): boolean {
	return pathname === leftPath && window.location.pathname !== pathname;
}

/** Compares this tab with the browser's session and does what follows from it. */
export function checkTabAccount(): void {
	if (!hasAccountMoved()) {
		if (timer !== null) clearInterval(timer);
		timer = null;
		forgetLeaving();
		setState("same");
		const waiting = waiters;
		waiters = [];
		for (const resume of waiting) resume();
		return;
	}
	if (state() === "leaving" || state() === "slow") return;
	if (state() === "same") movedAt = Date.now();
	timer ??= setInterval(checkTabAccount, RECHECK_MS);
	if (hasUnfinishedWork()) return setState("held");
	if (writesInFlight > 0 && Date.now() - movedAt < WRITES_WAIT_MS) return setState("waiting");
	if (state() !== "stuck" && mayReload()) loadSignedInAccount();
	else setState("stuck");
}

/**
 * Resolves once `user`, the account this tab shows, is the browser's (again). It never does in a tab that leaves for
 * another account or took one itself, or signed out: what was asked for one account is not done as another.
 */
export function untilSameAccount(signal?: AbortSignal | null, user = tabUser): Promise<void> {
	const gone = user !== tabUser || signedOutHere;
	if (!gone && !hasAccountMoved()) return Promise.resolve();
	checkTabAccount();
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason);
		const onAbort = () => reject(signal?.reason);
		signal?.addEventListener("abort", onAbort, { once: true });
		if (gone) return;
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
	return view.state;
}

/** What the notice says; the same object until something in it changes. */
export function tabAccountView(): TabAccountView {
	return view;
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
	window.addEventListener?.("pageshow", (event) => {
		// Left for the other account and brought back as it was: it decides again.
		if (event.persisted) {
			forgetLeaving();
			if (state() === "leaving" || state() === "slow") setState("same");
		}
		checkTabAccount();
	});
	document.addEventListener?.("visibilitychange", checkTabAccount);
	document.addEventListener?.("input", noteTyping, { capture: true, passive: true });
}
