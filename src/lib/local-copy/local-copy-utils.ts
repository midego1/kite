import {
	SESSION_USER_STORAGE_KEY,
	START_MAILBOXES_URL,
	START_SESSION_URL,
	isRememberedStartUrl,
	isStartListUrl,
} from "@/lib/start/start-request-utils";
import type { ConversationChange } from "./conversation-copy-types";

/**
 * The local copy of mail: an opt-in, per-browser setting (off by default) that keeps the last answers of the requests
 * a mail view starts with in IndexedDB, so a reload can draw them before the network answers. The server stays the
 * truth: every answer shown from the copy is asked for again at once and replaced by what the server says.
 *
 * What is kept is what the server answered this user for: the session (`/api/auth/me`), the mailbox list
 * (`/api/mailboxes`, the fields the app maps), the first page of message lists (the row fields in
 * `LOCAL_COPY_ROW_FIELDS` only) and the counts (the addresses a start may remember, see `isRememberedStartUrl`: never
 * a search, a later page or a list by meaning). In a store of their own, which the start never reads, it also keeps the
 * conversations opened last (conversation-copy-utils.ts). No attached files, no remote images.
 *
 * An answer belongs to the user it was asked for, and only when the server names the same one (`ANSWER_USER_HEADER`),
 * never to whoever is signed in when it is written: every change names its user, and a change of anyone but the copy's owner at the time of the write is left out.
 *
 * This file is the pure half (what may be kept, what is still usable, what is evicted, the inline reader); the
 * browser half is local-copy.ts.
 */

/** localStorage: the id of the user who turned the copy on in this browser. Absent means off. */
export const LOCAL_COPY_SETTING_KEY = "kite-local-mail";
/**
 * localStorage: set before the first write and removed after a wipe, so a browser that never kept mail never opens
 * IndexedDB. While a wipe is on its way it holds `LOCAL_COPY_WIPING`: nothing is read from the copy then, and the
 * next page finishes a wipe that was cut short.
 */
export const LOCAL_COPY_KEPT_KEY = "kite-local-mail-kept";
export const LOCAL_COPY_WIPING = "wipe";
/** localStorage: the keyboard shortcuts setting as last saved in this browser (kept-shortcuts.ts). */
export const LOCAL_COPY_SHORTCUTS_KEY = "kite-local-mail-shortcuts";
/**
 * localStorage: the conversations removed lately (message ids and times), noted before IndexedDB is asked to remove
 * them: a tab that closes first leaves the removal to the next page (conversation-copy-utils.ts).
 */
export const LOCAL_COPY_FORGOTTEN_KEY = "kite-local-mail-forgotten";
/** localStorage: the signed-in user's id. */
export const LOCAL_COPY_SESSION_KEY = SESSION_USER_STORAGE_KEY;
export const LOCAL_COPY_DB = "kite-local-mail";
/**
 * The database version. The copy is disposable, so a new version never migrates: every store is dropped and made
 * again empty. A browser that finds a newer version than its code knows (an older tab, a rollback) treats the copy
 * as unavailable and deletes it on its next write.
 */
export const LOCAL_COPY_DB_VERSION = 2;
export const LOCAL_COPY_STORE = "answers";
/** The conversations opened last, apart from the answers so that a start never reads them. */
export const LOCAL_COPY_CONVERSATIONS = "conversations";
/** The property of `window` the inline script leaves what it read on. */
export const LOCAL_COPY_GLOBAL = "__kiteLocal";
/**
 * Message lists kept at most; the one written longest ago goes first.
 * @public Exercised by the unit tests.
 */
export const LOCAL_COPY_MAX_LISTS = 12;
/**
 * Counts answers kept at most.
 * @public Exercised by the unit tests.
 */
export const LOCAL_COPY_MAX_COUNTS = 6;
/**
 * An answer older than this is neither shown nor kept.
 * @public Exercised by the unit tests.
 */
export const LOCAL_COPY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** How long after the page started an answer may still be handed out; later every address is fetched as usual. */
export const LOCAL_COPY_HAND_OUT_MS = 30_000;
/**
 * How long the app waits for the inline reader once it first asks for an answer; then the start goes on without the
 * copy. Counted from the app's first question, not from the page's start: on a slow device the app's code takes
 * longer to load than any fixed time, and the read has usually finished long before.
 */
export const LOCAL_COPY_WAIT_MS = 300;

/** One kept answer. `key` is the user and the address, so two users' answers can never share a row. */
export type LocalCopyRecord = {
	key: string;
	user: string;
	url: string;
	/** The build that wrote it: an answer is only ever read by the code that wrote it. */
	build: string;
	/** `Date.now()` when it was written. */
	at: number;
	body: unknown;
};

/** What the inline script leaves on `window[LOCAL_COPY_GLOBAL]`. */
export type LocalCopyHandle = {
	/** `performance.now()` when the read started. */
	at: number;
	user: string;
	/** The usable answers by address, or null when the copy could not be read. */
	answers: Promise<Record<string, unknown> | null>;
};

export type LocalCopyKind = "session" | "mailboxes" | "list" | "counts";

/** What kind of answer `url` is, or null when it is never kept. */
export function localCopyKind(url: string): LocalCopyKind | null {
	if (url === START_SESSION_URL) return "session";
	if (url === START_MAILBOXES_URL) return "mailboxes";
	if (!isRememberedStartUrl(url)) return null;
	return isStartListUrl(url) ? "list" : "counts";
}

/** @public Exercised by the unit tests. */
export function localCopyKey(user: string, url: string): string {
	return `${user}\n${url}`;
}

/**
 * Whether a stored row may be shown to, and kept for, `user` running `build` at `now`.
 * @public Exercised by the unit tests.
 */
export function isUsableRecord(record: unknown, user: string, build: string, now: number): record is LocalCopyRecord {
	if (!record || typeof record !== "object") return false;
	const row = record as Partial<LocalCopyRecord>;
	return (
		row.user === user &&
		row.build === build &&
		typeof row.url === "string" &&
		row.key === localCopyKey(user, row.url) &&
		typeof row.at === "number" &&
		now - row.at <= LOCAL_COPY_MAX_AGE_MS &&
		row.at <= now + 60_000 &&
		localCopyKind(row.url) !== null
	);
}

/**
 * The fields of a message list row that are kept. Left out on purpose: Bcc recipients, the spam score, signals and
 * analysis, and the storage key. A field the list starts to draw from is added here.
 */
export const LOCAL_COPY_ROW_FIELDS = [
	"id",
	"userId",
	"mailboxId",
	"folderId",
	"direction",
	"providerMessageId",
	"fromAddr",
	"toAddr",
	"ccAddr",
	"fromContactName",
	"fromContactHasAvatar",
	"toContactName",
	"subject",
	"snippet",
	"status",
	"read",
	"starred",
	"snoozedUntil",
	"threadId",
	"inReplyTo",
	"references",
	"spamVerdict",
	"threadCount",
	"threadUnread",
	"threadInboundCount",
	"threadMessageIds",
	"agentSuggestions",
	"sendState",
	"hasAttachments",
	"screenerPending",
	"via",
	"lineSummary",
	"createdAt",
] as const;

function keptRow(row: unknown): unknown {
	if (!row || typeof row !== "object") return row;
	const kept: Record<string, unknown> = {};
	for (const field of LOCAL_COPY_ROW_FIELDS) {
		if (field in row) kept[field] = (row as Record<string, unknown>)[field];
	}
	return kept;
}

/**
 * A message list answer as it is kept: its rows cut down to `LOCAL_COPY_ROW_FIELDS`.
 * @public Exercised by the unit tests.
 */
export function keptListAnswer(body: unknown): unknown {
	const messages = (body as { messages?: unknown } | null)?.messages;
	if (!Array.isArray(messages)) return body;
	return { ...(body as object), messages: messages.map(keptRow) };
}

/** One change to the copy; changes are applied in the order they were asked for. */
export type LocalCopyChange = {
	/** The user the change is for: who the answer was asked for, not who is signed in when it is written. */
	user: string;
	/** `Date.now()` when it was asked for. */
	at: number;
} & (
	| { type: "put"; url: string; body: unknown }
	/** Forgets every answer of these kinds kept up to `at`; one kept later (by another tab) stays. */
	| { type: "drop"; kinds: readonly LocalCopyKind[] }
	/** Replaces the body of every answer of a kind; `rewrite` returns the body unchanged to leave one alone. */
	| { type: "rewrite"; kind: LocalCopyKind; rewrite: (body: unknown, url: string) => unknown }
	| ConversationChange
);

/** Whether a change concerns the kept answers, not only the conversations. */
export function changesAnswers(change: LocalCopyChange): boolean {
	return change.type === "put" || change.type === "drop" || change.type === "rewrite";
}

/**
 * The rows the store should hold after `changes`: what was there and is still usable, changed, within the limits.
 * Rows of another user, another build or past their age are never carried over, and a change for anyone but `user`
 * (an answer that was on its way when another tab changed the account) is left out.
 */
export function nextLocalCopyRecords(
	stored: readonly unknown[],
	changes: readonly LocalCopyChange[],
	user: string,
	build: string,
	now: number,
): LocalCopyRecord[] {
	const rows = new Map<string, LocalCopyRecord>();
	for (const record of stored) if (isUsableRecord(record, user, build, now)) rows.set(record.url, record);
	for (const change of changes) {
		if (change.user !== user) continue;
		if (change.type === "put") {
			const kind = localCopyKind(change.url);
			if (kind === null) continue;
			rows.set(change.url, {
				key: localCopyKey(user, change.url),
				user,
				url: change.url,
				build,
				at: Math.min(change.at, now),
				body: kind === "list" ? keptListAnswer(change.body) : change.body,
			});
		} else if (change.type === "drop") {
			for (const [url, row] of [...rows]) {
				const kind = localCopyKind(url);
				if (kind && change.kinds.includes(kind) && row.at <= change.at) rows.delete(url);
			}
		} else if (change.type === "rewrite") {
			for (const [url, row] of rows) {
				if (localCopyKind(url) !== change.kind) continue;
				const body = change.rewrite(row.body, url);
				if (body !== row.body) rows.set(url, { ...row, body });
			}
		}
	}
	const kept = [...rows.values()];
	const newestFirst = (kind: LocalCopyKind) =>
		kept.filter((row) => localCopyKind(row.url) === kind).sort((a, b) => b.at - a.at);
	const evicted = new Set([
		...newestFirst("list").slice(LOCAL_COPY_MAX_LISTS),
		...newestFirst("counts").slice(LOCAL_COPY_MAX_COUNTS),
	]);
	return kept.filter((row) => !evicted.has(row));
}

/** The mail views: the only pages that start from the copy (the same pages a start-up request is sent for). */
const MAIL_VIEW_PAGES = ["inbox", "starred", "snoozed", "sent", "drafts", "archived", "spam", "trash", "folders"];

/**
 * Runs in <head>: when this browser's signed-in user turned the copy on and the page is a mail view, it reads the
 * copy and leaves the usable answers on `window` (local-copy.ts hands them out). It only reads: rows of another
 * user or build, or past their age, are left out here and removed by the next write. Any failure (no IndexedDB, a
 * private window, a newer database version) resolves to null and the page starts as usual; a read that hangs never
 * resolves, and the app stops waiting for it after `LOCAL_COPY_WAIT_MS`.
 * Without the setting it does nothing, so IndexedDB is never opened.
 */
export function localCopyScript(build: string): string {
	return `(() => {
	try {
		const user = localStorage.getItem(${JSON.stringify(LOCAL_COPY_SESSION_KEY)});
		if (!user || localStorage.getItem(${JSON.stringify(LOCAL_COPY_SETTING_KEY)}) !== user) return;
		if (localStorage.getItem(${JSON.stringify(LOCAL_COPY_KEPT_KEY)}) === ${JSON.stringify(LOCAL_COPY_WIPING)}) return;
		if (!${JSON.stringify(MAIL_VIEW_PAGES)}.includes(location.pathname.split("/").filter(Boolean)[0])) return;
		const build = ${JSON.stringify(build)};
		const store = ${JSON.stringify(LOCAL_COPY_STORE)};
		window[${JSON.stringify(LOCAL_COPY_GLOBAL)}] = {
			at: performance.now(),
			user,
			answers: new Promise((resolve) => {
				let done = false;
				const finish = (value) => {
					if (done) return;
					done = true;
					resolve(value);
				};
				try {
					const open = indexedDB.open(${JSON.stringify(LOCAL_COPY_DB)}, ${LOCAL_COPY_DB_VERSION});
					open.onupgradeneeded = () => {
						const db = open.result;
						for (const name of Array.from(db.objectStoreNames)) db.deleteObjectStore(name);
						db.createObjectStore(store, { keyPath: "key" });
						db.createObjectStore(${JSON.stringify(LOCAL_COPY_CONVERSATIONS)}, { keyPath: "key" });
					};
					open.onblocked = () => finish(null);
					open.onerror = (event) => {
						event.preventDefault();
						finish(null);
					};
					open.onsuccess = () => {
						const db = open.result;
						try {
							const all = db.transaction(store, "readonly").objectStore(store).getAll();
							all.onerror = (event) => {
								event.preventDefault();
								db.close();
								finish(null);
							};
							all.onsuccess = () => {
								db.close();
								const now = Date.now();
								const answers = {};
								for (const row of all.result) {
									if (!row || row.user !== user || row.build !== build || row.key !== user + "\\n" + row.url) continue;
									if (typeof row.at !== "number" || now - row.at > ${LOCAL_COPY_MAX_AGE_MS} || row.at > now + 60000) continue;
									answers[row.url] = row.body;
								}
								finish(answers);
							};
						} catch {
							db.close();
							finish(null);
						}
					};
				} catch {
					finish(null);
				}
			}),
		};
	} catch {}
})();`;
}
