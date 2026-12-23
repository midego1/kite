import { BUILD_TIME, BUILD_VERSION_LABEL } from "@/lib/build-version";
import { ANSWER_USER_HEADER } from "@/lib/start/start-request-utils";
import {
	LOCAL_COPY_DB,
	LOCAL_COPY_DB_VERSION,
	LOCAL_COPY_GLOBAL,
	LOCAL_COPY_HAND_OUT_MS,
	LOCAL_COPY_KEPT_KEY,
	LOCAL_COPY_SESSION_KEY,
	LOCAL_COPY_SETTING_KEY,
	LOCAL_COPY_SHORTCUTS_KEY,
	LOCAL_COPY_STORE,
	LOCAL_COPY_WAIT_MS,
	LOCAL_COPY_WIPING,
	localCopyKind,
	nextLocalCopyRecords,
	type LocalCopyChange,
	type LocalCopyHandle,
	type LocalCopyKind,
} from "./local-copy-utils";

/**
 * The browser's half of the local copy (local-copy-utils.ts): hands the answers the inline script read to the code
 * that asks for those addresses (once each, while the page starts), writes new answers, and wipes.
 *
 * Every failure is silent and leaves the app as it is without the copy: no IndexedDB, a private window, a full
 * disk (the copy is wiped, so it is never half written), a newer database version.
 */

/** The build an answer is tied to: the code that wrote it is the only code that reads it. */
export const LOCAL_COPY_BUILD = `${BUILD_VERSION_LABEL} ${BUILD_TIME}`;
/** Fired in this tab when the setting changed. */
const SETTING_CHANGED_EVENT = "kite:local-copy-setting";
/** Writes wait this long, so they are batched into one transaction and stay out of the way of the start. */
const WRITE_DELAY_MS = 400;
/**
 * A drop waits this long for the answer that replaces what it drops. The tab asks for the lists on screen again
 * right after a change, so their rows in the copy are replaced in one transaction instead of being absent until that
 * answer has come: a reload in between still starts from the copy (one change behind, which the server corrects).
 */
const DROP_DELAY_MS = 3_000;

type LocalWindow = Window & { [LOCAL_COPY_GLOBAL]?: LocalCopyHandle | null };

function readItem(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

function removeItem(key: string): void {
	try {
		localStorage.removeItem(key);
	} catch {
		// Nothing was stored.
	}
}

/** The signed-in user when they turned the copy on in this browser, else null. Read every time: another tab may turn it off. */
function copyOwner(): string | null {
	if (typeof window === "undefined") return null;
	const user = readItem(LOCAL_COPY_SESSION_KEY);
	// "legacy-session" stands for a session from before the id was kept (auth/client.ts): it names no user.
	return user && user !== "legacy-session" && readItem(LOCAL_COPY_SETTING_KEY) === user ? user : null;
}

/**
 * The user this browser believes is signed in while the server's session is somebody else's (`endLocalCopyOf`).
 * Answers this tab gets then are the other user's, so none is kept under this name until a session check agrees again.
 */
let disprovedUser: string | null = null;

/** Whose answers this tab may write: the copy's owner, unless the server said that they are not who is signed in. */
function copyWriter(): string | null {
	const user = copyOwner();
	return user === disprovedUser ? null : user;
}

/** Whether mail is kept in this browser for the signed-in user. */
export function isLocalCopyOn(): boolean {
	return copyOwner() !== null;
}

/**
 * The user an answer asked for now may be kept for, or null while the copy is off. Read when the request is sent and
 * handed to `answerCopyUser` with its answer: by then another tab may have switched this browser to another account.
 */
export function localCopyUser(): string | null {
	return copyWriter();
}

/** The server's session is `user`'s, as this browser believed: answers may be kept for them (again). */
export function confirmLocalCopyUser(user: string): void {
	if (disprovedUser === user) disprovedUser = null;
}

/**
 * The server's session is not `believed`'s, the user this browser says is signed in: the copy goes, and nothing this
 * tab still receives is kept under their name.
 */
export function endLocalCopyOf(believed: string | null): Promise<void> {
	disprovedUser = believed;
	return wipeLocalCopy();
}

/**
 * The user `response` may be kept for: `askedFor` (`localCopyUser()` when the request was sent), and only when the
 * server says that it answered for them (`ANSWER_USER_HEADER`). Another tab may have changed the session cookie and
 * closed before it changed the session key, so what this browser believes proves nothing. An answer that names nobody
 * is not kept; one that names somebody else also ends the copy, as a session check that does.
 */
export function answerCopyUser(askedFor: string | null, response: Response): string | null {
	if (askedFor === null) return null;
	const answered = response.headers.get(ANSWER_USER_HEADER);
	if (answered === askedFor) return askedFor;
	// Only while the browser still believes it: after a finished switch the copy is the new user's, or already gone.
	if (answered && copyOwner() === askedFor) void endLocalCopyOf(askedFor);
	return null;
}

/** For `useSyncExternalStore`: the setting changed here or in another tab. */
export function subscribeToLocalCopySetting(onChange: () => void): () => void {
	window.addEventListener("storage", onChange);
	window.addEventListener(SETTING_CHANGED_EVENT, onChange);
	return () => {
		window.removeEventListener("storage", onChange);
		window.removeEventListener(SETTING_CHANGED_EVENT, onChange);
	};
}

/** Turns the copy on for the signed-in user, or off, which wipes it at once. */
export function setLocalCopy(on: boolean): void {
	const user = readItem(LOCAL_COPY_SESSION_KEY);
	if (on && user && user !== "legacy-session") {
		try {
			localStorage.setItem(LOCAL_COPY_SETTING_KEY, user);
		} catch {
			// Without storage the setting stays off.
		}
	} else {
		// The setting goes first: a write another tab has waiting checks it right before it writes.
		removeItem(LOCAL_COPY_SETTING_KEY);
		// Always deleted, whatever the marker says: a row must never outlive the switch.
		void wipeLocalCopy(true);
	}
	window.dispatchEvent(new Event(SETTING_CHANGED_EVENT));
}

// ---- Reading: the answers the inline script found, handed out once each while the page starts.

const taken = new Set<string>();
let sessionFromCopy = false;
/** What a handle read, or null once the app has waited `LOCAL_COPY_WAIT_MS` for it; made at the app's first question. */
const reads = new WeakMap<LocalCopyHandle, Promise<Record<string, unknown> | null>>();

function readOf(start: LocalCopyHandle): Promise<Record<string, unknown> | null> {
	let read = reads.get(start);
	if (!read) {
		read = new Promise((resolve) => {
			const timer = setTimeout(() => resolve(null), LOCAL_COPY_WAIT_MS);
			const settle = (answers: Record<string, unknown> | null) => {
				clearTimeout(timer);
				resolve(answers);
			};
			start.answers.then(settle, () => settle(null));
		});
		reads.set(start, read);
	}
	return read;
}

function pending(): LocalCopyHandle | null {
	if (typeof window === "undefined") return null;
	const start = (window as LocalWindow)[LOCAL_COPY_GLOBAL];
	if (!start) return null;
	if (performance.now() - start.at <= LOCAL_COPY_HAND_OUT_MS && copyOwner() === start.user) return start;
	forgetLocalAnswers();
	return null;
}

/**
 * Drops what the inline script read: the page is running, the mail changed, the account changed or the copy was wiped.
 * @public Exercised by the unit tests.
 */
export function forgetLocalAnswers(): void {
	taken.clear();
	if (typeof window !== "undefined") (window as LocalWindow)[LOCAL_COPY_GLOBAL] = null;
}

/**
 * The copy's answer for `url`, or null when it has none; a plain null (no promise) when no copy was read at all, so
 * a browser without the setting takes exactly the path it always took. An address is answered once: whoever shows
 * the answer asks the server next, and that request must reach it.
 */
export function takeLocalAnswer<T>(url: string): Promise<T | null> | null {
	const start = pending();
	if (!start || taken.has(url) || localCopyKind(url) === null) return null;
	taken.add(url);
	return readOf(start).then((answers) => {
		if (!answers || pending() !== start || !(url in answers)) return null;
		if (localCopyKind(url) === "session") sessionFromCopy = true;
		return answers[url] as T;
	});
}

/** Whether this page was started from the copy (its session came from there): the startup screen then steps aside at once. */
export function startedFromLocalCopy(): boolean {
	return sessionFromCopy;
}

// ---- Writing: changes are collected and applied together, one transaction after another.

let changes: LocalCopyChange[] = [];
let writeTimer: ReturnType<typeof setTimeout> | null = null;
/** `Date.now()` at which `writeTimer` fires. */
let writeAt = 0;
let queue: Promise<void> = Promise.resolve();

function openDatabase(): Promise<IDBDatabase | null> {
	return new Promise((resolve) => {
		try {
			const open = indexedDB.open(LOCAL_COPY_DB, LOCAL_COPY_DB_VERSION);
			open.onupgradeneeded = () => {
				const db = open.result;
				for (const name of Array.from(db.objectStoreNames)) db.deleteObjectStore(name);
				db.createObjectStore(LOCAL_COPY_STORE, { keyPath: "key" });
			};
			open.onblocked = () => resolve(null);
			open.onerror = (event) => {
				event.preventDefault();
				resolve(null);
			};
			open.onsuccess = () => {
				const db = open.result;
				// Another tab wipes or upgrades: let it.
				db.onversionchange = () => db.close();
				resolve(db);
			};
		} catch {
			resolve(null);
		}
	});
}

function deleteDatabase(): Promise<void> {
	try {
		// Until the delete went through nothing is read from the copy, and a page that loads finishes it.
		localStorage.setItem(LOCAL_COPY_KEPT_KEY, LOCAL_COPY_WIPING);
	} catch {
		// Without storage nothing was kept.
	}
	return new Promise((resolve) => {
		try {
			const request = indexedDB.deleteDatabase(LOCAL_COPY_DB);
			request.onsuccess = () => {
				// A write that started meanwhile (another tab) set the marker again: its rows are not this delete's.
				if (readItem(LOCAL_COPY_KEPT_KEY) === LOCAL_COPY_WIPING) removeItem(LOCAL_COPY_KEPT_KEY);
				resolve();
			};
			request.onerror = (event) => {
				event.preventDefault();
				resolve();
			};
			// A connection another tab still holds delays the delete; it goes through once that tab lets go.
			request.onblocked = () => resolve();
		} catch {
			resolve();
		}
	});
}

/** Whether a wipe was asked for (here or in another tab) and its delete has not gone through. */
function isWiping(): boolean {
	return readItem(LOCAL_COPY_KEPT_KEY) === LOCAL_COPY_WIPING;
}

/** Applies `batch` in one transaction; false when the copy could not be written (it is then wiped). */
async function applyChanges(batch: LocalCopyChange[]): Promise<boolean> {
	const owner = copyWriter();
	// A change for anyone else was asked for before another tab changed the account: it is never written.
	if (!owner || !batch.some((next) => next.user === owner)) return true;
	// A tab that closed mid-wipe left rows behind: they go first, so this write never makes them readable again.
	if (isWiping()) await deleteDatabase();
	if (isWiping()) return true;
	try {
		localStorage.setItem(LOCAL_COPY_KEPT_KEY, "1");
	} catch {
		return true;
	}
	const db = await openDatabase();
	if (!db) return false;
	return new Promise<boolean>((resolve) => {
		// Read again now: the setting or the account may have changed while the database opened.
		const user = copyWriter();
		if (!user || isWiping()) {
			db.close();
			resolve(true);
			return;
		}
		try {
			const transaction = db.transaction(LOCAL_COPY_STORE, "readwrite");
			const store = transaction.objectStore(LOCAL_COPY_STORE);
			const all = store.getAll();
			all.onsuccess = () => {
				const rows = nextLocalCopyRecords(all.result as unknown[], batch, user, LOCAL_COPY_BUILD, Date.now());
				store.clear();
				for (const row of rows) store.put(row);
			};
			transaction.oncomplete = () => {
				db.close();
				resolve(true);
			};
			const failed = (event: Event) => {
				event.preventDefault();
				db.close();
				resolve(false);
			};
			transaction.onabort = failed;
			transaction.onerror = failed;
		} catch {
			db.close();
			resolve(false);
		}
	});
}

function flush(): void {
	writeTimer = null;
	const batch = changes;
	changes = [];
	if (batch.length === 0) return;
	queue = queue
		.then(() => applyChanges(batch))
		// A copy that cannot be written (no room, a newer version, a damaged store) is removed, never left half written.
		.then((written) => (written ? undefined : deleteDatabase()))
		.catch(() => undefined);
}

type ChangeKind = LocalCopyChange extends infer C ? (C extends unknown ? Omit<C, "user" | "at"> : never) : never;

function change(next: ChangeKind, user: string | null, delayMs = WRITE_DELAY_MS): void {
	if (typeof indexedDB === "undefined" || !user || copyWriter() !== user) return;
	changes.push({ ...next, user, at: Date.now() });
	// The earliest deadline asked for wins: an answer that arrives while a drop waits writes both.
	const at = Date.now() + delayMs;
	if (writeTimer !== null && writeAt <= at) return;
	if (writeTimer !== null) clearTimeout(writeTimer);
	writeAt = at;
	writeTimer = setTimeout(flush, delayMs);
}

/**
 * Keeps the server's answer for `url`, when `url` is one the copy keeps and `user` (the user the answer
 * itself names: `answerCopyUser`, or the session's own) still owns the copy.
 */
export function saveLocalAnswer(url: string, body: unknown, user: string | null): void {
	if (localCopyKind(url) !== null) change({ type: "put", url, body }, user);
}

/**
 * Forgets every kept answer of these kinds (the mail changed: what was kept may no longer be true), together with
 * the next answer that is kept, or after `DROP_DELAY_MS` when none comes.
 */
export function dropLocalAnswers(kinds: readonly LocalCopyKind[]): void {
	// For whoever owns the copy now: a drop only ever removes, and only what was kept before it.
	change({ type: "drop", kinds }, copyWriter(), DROP_DELAY_MS);
}

/** Changes every kept answer of a kind the way the tab's own caches, filled for `user`, were just changed. */
export function rewriteLocalAnswers(
	kind: LocalCopyKind,
	rewrite: (body: unknown) => unknown,
	user: string | null,
): void {
	change({ type: "rewrite", kind, rewrite }, user);
}

/**
 * Removes the copy: the setting was turned off, the user signed out, the account changed or the session ended.
 * A browser that never kept anything does not touch IndexedDB. `keepShortcuts` leaves the kept shortcuts setting
 * (kept-shortcuts.ts).
 */
export function wipeLocalCopy(always = false, keepShortcuts = false): Promise<void> {
	forgetLocalAnswers();
	sessionFromCopy = false;
	changes = [];
	if (writeTimer !== null) clearTimeout(writeTimer);
	writeTimer = null;
	if (typeof window === "undefined") return Promise.resolve();
	if (!keepShortcuts) removeItem(LOCAL_COPY_SHORTCUTS_KEY);
	if (typeof indexedDB === "undefined") return Promise.resolve();
	if (!always && readItem(LOCAL_COPY_KEPT_KEY) === null && readItem(LOCAL_COPY_SETTING_KEY) === null)
		return Promise.resolve();
	try {
		// Said before the delete is even queued: a tab closed right now leaves the wipe to the next page.
		localStorage.setItem(LOCAL_COPY_KEPT_KEY, LOCAL_COPY_WIPING);
	} catch {
		// Without storage nothing was kept.
	}
	queue = queue.then(deleteDatabase).catch(() => undefined);
	return queue;
}

/** @public Exercised by the unit tests: resolves once every change asked for so far is written. */
export function localCopySettled(): Promise<void> {
	if (writeTimer !== null) {
		clearTimeout(writeTimer);
		flush();
	}
	return queue;
}

if (typeof window !== "undefined") {
	// What was read shows mail as it was when the page loaded; after a change made here every address is fetched.
	// A realtime notice ends nothing: one comes each time the socket opens, often before the list was asked for, and
	// whatever is drawn from the copy is asked for again at once, so the change it announces follows by itself.
	window.addEventListener?.("kite:messages-changed", (event) => {
		if (!(event as CustomEvent<{ realtime?: boolean }>).detail?.realtime) forgetLocalAnswers();
	});
	// A wipe a navigation or a closed tab cut short is finished by the next page.
	const kept = readItem(LOCAL_COPY_KEPT_KEY);
	if (isWiping() || (kept !== null && !copyOwner())) void wipeLocalCopy();
}
