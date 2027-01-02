import assert from "node:assert/strict";
import test from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { bundleModules } from "./support/modules-bundle.mjs";

// The browser half reads `window`, `localStorage` and `indexedDB` as a page would; each test starts with empty ones.
const stored = new Map();
globalThis.localStorage = {
	getItem: (key) => stored.get(key) ?? null,
	setItem: (key, value) => stored.set(key, String(value)),
	removeItem: (key) => stored.delete(key),
};
globalThis.window = new EventTarget();
globalThis.location = { pathname: "/inbox" };
globalThis.indexedDB = new IDBFactory();
const fetched = [];
let answers = new Map();
/** Whose session cookie the server sees; null for whoever this browser says is signed in. */
let cookieUser = null;
const answerFetch = async (url) => {
	fetched.push(String(url));
	const body = answers.get(String(url));
	return new Response(JSON.stringify(body ?? { error: "not found" }), {
		status: body ? 200 : 404,
		headers: {
			"Content-Type": "application/json",
			...(body ? { "X-Kite-User": cookieUser ?? stored.get("kite-session-user") ?? "" } : {}),
		},
	});
};
globalThis.fetch = answerFetch;

// The pure half with its source map, so the coverage gate sees it; the browser half reaches a wide slice of the app.
const {
	LOCAL_COPY_DB,
	LOCAL_COPY_DB_VERSION,
	LOCAL_COPY_GLOBAL,
	LOCAL_COPY_KEPT_KEY,
	LOCAL_COPY_MAX_AGE_MS,
	LOCAL_COPY_MAX_COUNTS,
	LOCAL_COPY_MAX_LISTS,
	LOCAL_COPY_SETTING_KEY,
	LOCAL_COPY_STORE,
	LOCAL_COPY_WAIT_MS,
	LOCAL_COPY_WIPING,
	isUsableRecord,
	keptListAnswer,
	localCopyKey,
	localCopyKind,
	localCopyScript,
	nextLocalCopyRecords,
} = await bundleModules("kite-local-copy-utils-", [
	[
		"LOCAL_COPY_DB, LOCAL_COPY_DB_VERSION, LOCAL_COPY_GLOBAL, LOCAL_COPY_KEPT_KEY, LOCAL_COPY_MAX_AGE_MS, LOCAL_COPY_MAX_COUNTS, LOCAL_COPY_MAX_LISTS, LOCAL_COPY_SETTING_KEY, LOCAL_COPY_STORE, LOCAL_COPY_WAIT_MS, LOCAL_COPY_WIPING, isUsableRecord, keptListAnswer, localCopyKey, localCopyKind, localCopyScript, nextLocalCopyRecords",
		"src/lib/local-copy/local-copy-utils.ts",
	],
]);
const {
	LOCAL_COPY_BUILD,
	confirmLocalCopyUser,
	forgetLocalAnswers,
	isLocalCopyOn,
	localCopySettled,
	localCopyUser,
	saveLocalAnswer,
	dropLocalAnswers,
	rewriteLocalAnswers,
	setLocalCopy,
	startedFromLocalCopy,
	takeLocalAnswer,
	wipeLocalCopy,
	fetchMessageList,
	fetchMessageCounts,
	isLocalAnswer,
	isRefusedList,
	markMessagesReadInCaches,
	clearMessageClientState,
	localAuthMe,
	fetchAuthMe,
	updateShortcutsEnabled,
	fetchMailboxOptions,
	isFailedMailboxList,
	clearMailboxClientState,
	START_GLOBAL,
	forgetStartRequest,
	settleTabAccount,
} = await bundleModules(
	"kite-local-copy-",
	[
		[
			"LOCAL_COPY_BUILD, confirmLocalCopyUser, forgetLocalAnswers, isLocalCopyOn, localCopySettled, localCopyUser, saveLocalAnswer, dropLocalAnswers, rewriteLocalAnswers, setLocalCopy, startedFromLocalCopy, takeLocalAnswer, wipeLocalCopy",
			"src/lib/local-copy/local-copy.ts",
		],
		[
			"fetchMessageList, fetchMessageCounts, isLocalAnswer, isRefusedList, markMessagesReadInCaches, clearMessageClientState",
			"src/hooks/utils.ts",
		],
		["localAuthMe, fetchAuthMe", "src/lib/auth/me-client.ts"],
		["updateShortcutsEnabled", "src/components/shortcuts/use-shortcuts-enabled-utils.ts"],
		["fetchMailboxOptions, isFailedMailboxList, clearMailboxClientState", "src/components/mailbox-provider-utils.ts"],
		["START_GLOBAL", "src/lib/start/start-request-utils.ts"],
		["forgetStartRequest", "src/lib/start/start-request.ts"],
		["settleTabAccount", "src/lib/auth/tab-account.ts"],
	],
	{ sourcemap: false },
);

const SESSION = "/api/auth/me";
const MAILBOXES = "/api/mailboxes";
const INBOX = "/api/messages?timeZone=UTC&direction=inbound&status=received&mailboxId=mb_1&limit=25&group=thread";
const COUNTS = "/api/messages/counts?mailboxId=mb_1";
const SESSION_KEY = "kite-session-user";

/** Keeps an answer asked for by whoever is signed in right now, as a request sent and answered at once would. */
const save = (url, body, user = stored.get(SESSION_KEY) ?? null) => saveLocalAnswer(url, body, user);

/** A new, empty browser: nothing stored, nothing in IndexedDB, nothing read at the start. */
async function freshBrowser({ user = "user_a", on = true, page = "/inbox" } = {}) {
	await localCopySettled();
	stored.clear();
	globalThis.indexedDB = new IDBFactory();
	globalThis.location = { pathname: page };
	forgetLocalAnswers();
	forgetStartRequest();
	clearMessageClientState();
	clearMailboxClientState();
	globalThis.fetch = answerFetch;
	fetched.length = 0;
	answers = new Map();
	cookieUser = null;
	if (user) stored.set(SESSION_KEY, user);
	// What an earlier test's session check said about this user is not this browser's.
	confirmLocalCopyUser(user);
	// Nor is the account an earlier test's tab showed: a new page has none until its first answer.
	settleTabAccount(null);
	if (on && user) stored.set(LOCAL_COPY_SETTING_KEY, user);
}

/** Every row in the store, or null when the database does not exist. */
async function rows() {
	const names = (await indexedDB.databases()).map((db) => db.name);
	if (!names.includes(LOCAL_COPY_DB)) return null;
	return new Promise((resolve, reject) => {
		const open = indexedDB.open(LOCAL_COPY_DB);
		open.onerror = () => reject(open.error);
		open.onsuccess = () => {
			const db = open.result;
			if (!db.objectStoreNames.contains(LOCAL_COPY_STORE)) {
				db.close();
				resolve([]);
				return;
			}
			const all = db.transaction(LOCAL_COPY_STORE).objectStore(LOCAL_COPY_STORE).getAll();
			all.onsuccess = () => {
				db.close();
				resolve(all.result);
			};
		};
	});
}

/** A page load: runs the inline script as the browser would and returns what it left on `window`. */
function startPage(build = LOCAL_COPY_BUILD) {
	window[LOCAL_COPY_GLOBAL] = undefined;
	new Function(localCopyScript(build))();
	return window[LOCAL_COPY_GLOBAL] ?? null;
}

const list = (ids, read = false) => ({
	messages: ids.map((id) => ({ id, read, direction: "inbound", subject: `Subject ${id}` })),
	total: ids.length,
});
const counts = (unread) => ({
	counts: {
		folders: { inbox: { total: 9, unread } },
		customFolders: {},
		mailboxes: [{ mailboxId: "mb_1", total: 9, unread, inbox: 9 }],
	},
});

test("only the session, the mailboxes and what a start may remember are ever kept", () => {
	assert.equal(localCopyKind(SESSION), "session");
	assert.equal(localCopyKind(MAILBOXES), "mailboxes");
	assert.equal(localCopyKind(INBOX), "list");
	assert.equal(localCopyKind(COUNTS), "counts");
	// Never a search, a later page, a list by meaning, a message or its conversation.
	for (const url of [
		`${INBOX}&q=invoice`,
		`${INBOX}&offset=25`,
		`${INBOX}&cursor=abc`,
		`${INBOX}&semantic=0`,
		"/api/messages/msg_1",
		"/api/messages/msg_1/thread?detail=1",
		"/api/messages/navigation?id=msg_1",
		"/api/agent/suggestions",
		"https://example.com/api/mailboxes",
	])
		assert.equal(localCopyKind(url), null, url);
});

test("a row is usable only for its own user, the build that wrote it and for a week", () => {
	const now = 1_800_000_000_000;
	const row = { key: localCopyKey("user_a", INBOX), user: "user_a", url: INBOX, build: "b1", at: now - 1000, body: {} };
	assert.equal(isUsableRecord(row, "user_a", "b1", now), true);
	assert.equal(isUsableRecord(row, "user_b", "b1", now), false);
	assert.equal(isUsableRecord(row, "user_a", "b2", now), false);
	assert.equal(isUsableRecord({ ...row, at: now - LOCAL_COPY_MAX_AGE_MS - 1 }, "user_a", "b1", now), false);
	assert.equal(isUsableRecord({ ...row, at: now + 3_600_000 }, "user_a", "b1", now), false);
	// A row filed under another user's key, or one for an address that is never kept.
	assert.equal(isUsableRecord({ ...row, key: localCopyKey("user_b", INBOX) }, "user_a", "b1", now), false);
	assert.equal(
		isUsableRecord({ ...row, url: `${INBOX}&q=x`, key: localCopyKey("user_a", `${INBOX}&q=x`) }, "user_a", "b1", now),
		false,
	);
	assert.equal(isUsableRecord(null, "user_a", "b1", now), false);
});

test("changes are applied in order, foreign rows are not carried over and the oldest lists and counts are evicted", () => {
	const now = 1_800_000_000_000;
	const row = (user, url, at, body = {}) => ({ key: localCopyKey(user, url), user, url, build: "b1", at, body });
	const kept = nextLocalCopyRecords(
		[row("user_b", INBOX, now), row("user_a", SESSION, now - 5), row("user_a", COUNTS, now - 5, counts(4))],
		[
			{ type: "put", url: INBOX, body: list(["m1"]), user: "user_a", at: now },
			{ type: "put", url: `${INBOX}&q=secret`, body: list(["m9"]), user: "user_a", at: now },
			{ type: "rewrite", kind: "counts", rewrite: () => counts(3), user: "user_a", at: now },
			// Asked for while another user was signed in here: never written as this user's.
			{ type: "put", url: MAILBOXES, body: { mailboxes: [{ id: "mb_b" }] }, user: "user_b", at: now },
			{ type: "drop", kinds: ["session"], user: "user_b", at: now },
		],
		"user_a",
		"b1",
		now,
	);
	assert.deepEqual(kept.map((r) => r.url).sort(), [COUNTS, INBOX, SESSION].sort());
	assert.ok(kept.every((r) => r.user === "user_a" && r.key === localCopyKey("user_a", r.url)));
	assert.equal(kept.find((r) => r.url === COUNTS).body.counts.folders.inbox.unread, 3);

	assert.deepEqual(
		nextLocalCopyRecords(
			kept,
			[{ type: "drop", kinds: ["list", "counts"], user: "user_a", at: now }],
			"user_a",
			"b1",
			now,
		).map((r) => r.url),
		[SESSION],
	);
	// A drop removes what was kept up to its own moment: the list another tab kept after it stays.
	assert.deepEqual(
		nextLocalCopyRecords(
			kept,
			[{ type: "drop", kinds: ["list", "counts"], user: "user_a", at: now - 1 }],
			"user_a",
			"b1",
			now,
		)
			.map((r) => r.url)
			.sort(),
		[INBOX, SESSION].sort(),
	);

	const many = [];
	for (let i = 0; i < LOCAL_COPY_MAX_LISTS + 3; i++) many.push(row("user_a", `${INBOX}&folderId=f${i}`, now - i));
	for (let i = 0; i < LOCAL_COPY_MAX_COUNTS + 2; i++)
		many.push(row("user_a", `/api/messages/counts?mailboxId=mb_${i}`, now - i));
	const within = nextLocalCopyRecords(many, [], "user_a", "b1", now);
	assert.equal(within.filter((r) => localCopyKind(r.url) === "list").length, LOCAL_COPY_MAX_LISTS);
	assert.equal(within.filter((r) => localCopyKind(r.url) === "counts").length, LOCAL_COPY_MAX_COUNTS);
	// The newest stay.
	assert.ok(within.some((r) => r.url === `${INBOX}&folderId=f0`));
	assert.ok(!within.some((r) => r.url === `${INBOX}&folderId=f${LOCAL_COPY_MAX_LISTS + 2}`));
});

test("a kept list row holds only the fields the list draws from", () => {
	const row = {
		id: "m1",
		subject: "Hello",
		snippet: "Preview",
		fromAddr: "a@example.com",
		toAddr: "b@example.com",
		ccAddr: "c@example.com",
		bccAddr: "hidden@example.com",
		spamScore: 42,
		spamSignals: "[]",
		spamAnalyzedAt: "2026-01-01",
		spamAnalysisError: null,
		rawR2Key: "raw/key",
		trashedAt: null,
		somethingNew: "not listed",
		read: false,
		threadMessageIds: ["m1"],
	};
	const kept = keptListAnswer({ messages: [row, null], total: 1 });
	assert.deepEqual(kept, {
		messages: [
			{
				id: "m1",
				fromAddr: "a@example.com",
				toAddr: "b@example.com",
				ccAddr: "c@example.com",
				subject: "Hello",
				snippet: "Preview",
				read: false,
				threadMessageIds: ["m1"],
			},
			null,
		],
		total: 1,
	});
	assert.deepEqual(keptListAnswer({ error: "no" }), { error: "no" });
	const now = 1_800_000_000_000;
	const [stored] = nextLocalCopyRecords(
		[],
		[{ type: "put", url: INBOX, body: { messages: [row] }, user: "user_a", at: now }],
		"user_a",
		"b1",
		now,
	);
	assert.equal("bccAddr" in stored.body.messages[0], false);
	assert.equal("spamSignals" in stored.body.messages[0], false);
});

test("off by default: nothing opens or writes IndexedDB, and the start reads nothing", async () => {
	await freshBrowser({ on: false });
	assert.equal(isLocalCopyOn(), false);
	assert.equal(startPage(), null);
	assert.equal(takeLocalAnswer(INBOX), null);
	save(SESSION, { user: { id: "user_a" } });
	save(INBOX, list(["m1"]));
	dropLocalAnswers(["list"]);
	answers.set(INBOX, list(["m1"]));
	await fetchMessageList(new URLSearchParams(INBOX.split("?")[1]));
	await wipeLocalCopy();
	await localCopySettled();
	assert.deepEqual(await indexedDB.databases(), []);
	assert.equal(stored.has(LOCAL_COPY_KEPT_KEY), false);
});

test("on: answers are kept under the user's key and the next start hands each out once", async () => {
	await freshBrowser();
	assert.equal(isLocalCopyOn(), true);
	save(SESSION, { user: { id: "user_a", name: "Ada" } });
	save(INBOX, list(["m1", "m2"]));
	save(COUNTS, counts(2));
	save(`${INBOX}&q=secret`, list(["m9"]));
	await localCopySettled();
	const kept = await rows();
	assert.deepEqual(kept.map((r) => r.url).sort(), [COUNTS, INBOX, SESSION].sort());
	assert.ok(kept.every((r) => r.key === `user_a\n${r.url}` && r.build === LOCAL_COPY_BUILD));
	assert.equal(stored.get(LOCAL_COPY_KEPT_KEY), "1");

	const handle = startPage();
	assert.equal(handle.user, "user_a");
	assert.deepEqual(Object.keys(await handle.answers).sort(), [COUNTS, INBOX, SESSION].sort());
	assert.deepEqual(await takeLocalAnswer(INBOX), list(["m1", "m2"]));
	// Once: whoever showed it asks the server next.
	assert.equal(takeLocalAnswer(INBOX), null);
	// An address the copy has nothing for, and one it never keeps.
	assert.equal(await takeLocalAnswer(MAILBOXES), null);
	assert.equal(takeLocalAnswer("/api/messages/msg_1"), null);
});

test("the start reads nothing of another user, another build, an old copy, or on a page that is no mail view", async () => {
	await freshBrowser();
	save(INBOX, list(["m1"]));
	await localCopySettled();

	// Another build of the app.
	assert.deepEqual(await startPage("another build").answers, {});
	// Another user signed in here (their setting is off, so nothing is read at all).
	stored.set(SESSION_KEY, "user_b");
	assert.equal(startPage(), null);
	// ... and even with their own setting on, the first user's rows are not theirs.
	stored.set(LOCAL_COPY_SETTING_KEY, "user_b");
	assert.deepEqual(await startPage().answers, {});
	stored.set(SESSION_KEY, "user_a");
	stored.set(LOCAL_COPY_SETTING_KEY, "user_a");

	// Not a mail view.
	for (const page of ["/login", "/", "/settings/inbox", "/calendar", "/d/token"]) {
		globalThis.location = { pathname: page };
		assert.equal(startPage(), null, page);
	}
	globalThis.location = { pathname: "/folders/f1/msg_2" };
	assert.deepEqual(Object.keys(await startPage().answers), [INBOX]);

	// Signed out.
	stored.delete(SESSION_KEY);
	assert.equal(startPage(), null);
	stored.set(SESSION_KEY, "user_a");

	// A week later.
	const realNow = Date.now;
	Date.now = () => realNow() + LOCAL_COPY_MAX_AGE_MS + 60_000;
	try {
		assert.deepEqual(await startPage().answers, {});
	} finally {
		Date.now = realNow;
	}
});

test("without IndexedDB, or with a newer database version, the start and every write fall back silently", async () => {
	await freshBrowser();
	const real = globalThis.indexedDB;
	// A private window that has no IndexedDB at all.
	delete globalThis.indexedDB;
	try {
		assert.equal(await startPage().answers, null);
		save(INBOX, list(["m1"]));
		await localCopySettled();
		await wipeLocalCopy();
	} finally {
		globalThis.indexedDB = real;
	}
	// One that refuses to open.
	globalThis.indexedDB = {
		open() {
			throw new DOMException("denied", "SecurityError");
		},
		deleteDatabase() {
			throw new DOMException("denied", "SecurityError");
		},
	};
	try {
		assert.equal(await startPage().answers, null);
		save(INBOX, list(["m1"]));
		await localCopySettled();
		await wipeLocalCopy();
	} finally {
		globalThis.indexedDB = real;
	}
	// The delete could not run: it stays asked for, and nothing is read until a page finishes it.
	assert.equal(stored.get(LOCAL_COPY_KEPT_KEY), LOCAL_COPY_WIPING);
	assert.equal(startPage(), null);
	await wipeLocalCopy();
	assert.equal(stored.has(LOCAL_COPY_KEPT_KEY), false);

	// A database written by newer code (a rollback, an old tab): unreadable here, and removed by the next write.
	await new Promise((resolve, reject) => {
		const open = indexedDB.open(LOCAL_COPY_DB, LOCAL_COPY_DB_VERSION + 1);
		open.onupgradeneeded = () => open.result.createObjectStore("something-newer");
		open.onerror = () => reject(open.error);
		open.onsuccess = () => {
			open.result.close();
			resolve();
		};
	});
	assert.equal(await startPage().answers, null);
	save(INBOX, list(["m1"]));
	await localCopySettled();
	assert.equal(await rows(), null);
	// The write after that starts a new copy.
	save(INBOX, list(["m1"]));
	await localCopySettled();
	assert.deepEqual(
		(await rows()).map((r) => r.url),
		[INBOX],
	);
});

test("a read that never answers holds the start for a moment only, counted from the app's first question", async () => {
	await freshBrowser();
	const real = globalThis.indexedDB;
	// An IndexedDB whose open never answers.
	globalThis.indexedDB = { open: () => ({}) };
	try {
		const handle = startPage();
		assert.ok(handle);
		// The app's code arrives late; the wait starts only now.
		await new Promise((resolve) => setTimeout(resolve, 50));
		const asked = Date.now();
		assert.equal(await takeLocalAnswer(INBOX), null);
		const waited = Date.now() - asked;
		assert.ok(waited >= LOCAL_COPY_WAIT_MS - 20 && waited < LOCAL_COPY_WAIT_MS + 500, `${waited} ms`);
		// Everyone else who asks gets the same answer without waiting again.
		const again = Date.now();
		assert.equal(await takeLocalAnswer(COUNTS), null);
		assert.ok(Date.now() - again < 100);
	} finally {
		globalThis.indexedDB = real;
	}
});

test("a copy that cannot be written (no room) is removed whole", async () => {
	await freshBrowser();
	save(SESSION, { user: { id: "user_a" } });
	await localCopySettled();
	assert.equal((await rows()).length, 1);

	const { IDBObjectStore } = await import("fake-indexeddb");
	const put = IDBObjectStore.prototype.put;
	IDBObjectStore.prototype.put = function () {
		throw new DOMException("no room", "QuotaExceededError");
	};
	try {
		save(INBOX, list(["m1"]));
		await localCopySettled();
	} finally {
		IDBObjectStore.prototype.put = put;
	}
	assert.equal(await rows(), null);
	assert.equal(stored.has(LOCAL_COPY_KEPT_KEY), false);
});

test("turning the setting off wipes at once, and a write that was waiting writes nothing", async () => {
	await freshBrowser();
	save(INBOX, list(["m1"]));
	await localCopySettled();
	assert.equal((await rows()).length, 1);
	const handle = startPage();
	await handle.answers;

	save(COUNTS, counts(1));
	setLocalCopy(false);
	await localCopySettled();
	assert.equal(isLocalCopyOn(), false);
	assert.equal(await rows(), null);
	assert.equal(stored.has(LOCAL_COPY_SETTING_KEY), false);
	assert.equal(stored.has(LOCAL_COPY_KEPT_KEY), false);
	// What the start read is gone from memory too.
	assert.equal(takeLocalAnswer(INBOX), null);

	// On again: an empty copy, for this user.
	setLocalCopy(true);
	assert.equal(stored.get(LOCAL_COPY_SETTING_KEY), "user_a");
	save(INBOX, list(["m2"]));
	await localCopySettled();
	assert.deepEqual(
		(await rows()).map((r) => r.body.messages[0].id),
		["m2"],
	);
});

test("another tab turned the setting off or signed out: a write here writes nothing", async () => {
	await freshBrowser();
	save(INBOX, list(["m1"]));
	// The other tab removes the setting before this tab's write runs.
	stored.delete(LOCAL_COPY_SETTING_KEY);
	await localCopySettled();
	assert.deepEqual(await indexedDB.databases(), []);

	stored.set(LOCAL_COPY_SETTING_KEY, "user_a");
	save(INBOX, list(["m1"]));
	stored.delete(SESSION_KEY);
	await localCopySettled();
	assert.deepEqual(await indexedDB.databases(), []);
});

test("sign-out and an account switch leave IndexedDB empty, and the next user never reads the previous user's mail", async () => {
	await freshBrowser();
	save(SESSION, { user: { id: "user_a" } });
	save(INBOX, list(["m1"]));
	await localCopySettled();

	// Sign-out: the session key goes first (clearClientSessionKey), then the account's state is reset (providers.tsx).
	stored.delete(SESSION_KEY);
	await wipeLocalCopy();
	assert.equal(await rows(), null);
	assert.equal(stored.has(LOCAL_COPY_KEPT_KEY), false);

	// Signed in again and kept again; then another user signs in over it.
	stored.set(SESSION_KEY, "user_a");
	save(INBOX, list(["m1"]));
	await localCopySettled();
	assert.equal((await rows()).length, 1);
	stored.set(SESSION_KEY, "user_b");
	await wipeLocalCopy();
	assert.equal(await rows(), null);
	// The first user's setting names them alone: it is not on for the second.
	assert.equal(isLocalCopyOn(), false);
	save(INBOX, list(["b1"]));
	await localCopySettled();
	assert.deepEqual(await indexedDB.databases(), []);

	// Had the wipe been cut short, the second user turning the setting on still starts from nothing of the first's.
	stored.set(SESSION_KEY, "user_a");
	save(INBOX, list(["m1"]));
	await localCopySettled();
	stored.set(SESSION_KEY, "user_b");
	stored.set(LOCAL_COPY_SETTING_KEY, "user_b");
	assert.deepEqual(await startPage().answers, {});
	save(COUNTS, counts(1));
	await localCopySettled();
	assert.deepEqual(
		(await rows()).map((r) => [r.user, r.url]),
		[["user_b", COUNTS]],
	);
});

test("a wipe a navigation cut short is finished when the next page loads", async () => {
	await freshBrowser();
	save(INBOX, list(["m1"]));
	await localCopySettled();
	// The session ended and the page left for sign-in before the delete ran.
	stored.delete(SESSION_KEY);
	assert.equal((await rows()).length, 1);
	const next = await bundleModules(
		"kite-local-copy-next-",
		[["localCopySettled", "src/lib/local-copy/local-copy.ts"]],
		{ sourcemap: false },
	);
	await next.localCopySettled();
	assert.equal(await rows(), null);
	assert.equal(stored.has(LOCAL_COPY_KEPT_KEY), false);
});

test("a list the server refuses (404) is known as refused and never kept; an answered or a failed one is not", async () => {
	await freshBrowser();
	const params = new URLSearchParams(INBOX.split("?")[1]);
	const answer = async (status, body) => {
		clearMessageClientState();
		globalThis.fetch = async () => Response.json(body, { status });
		return fetchMessageList(params);
	};
	assert.equal(isRefusedList(await answer(404, { error: "Mailbox not found" })), true);
	await localCopySettled();
	assert.equal((await rows())?.length ?? 0, 0);
	assert.equal(isRefusedList(await answer(500, { error: "no" })), false);
	assert.equal(isRefusedList(await answer(200, list(["new1"]))), false);
});

test("a list from the copy is shown first, the next request reaches the server, and its answer is kept", async () => {
	await freshBrowser();
	save(INBOX, list(["old1", "old2"]));
	save(COUNTS, counts(5));
	await localCopySettled();
	startPage();
	const params = new URLSearchParams(INBOX.split("?")[1]);
	answers.set(INBOX, list(["new1"]));
	answers.set(COUNTS, counts(1));

	const first = await fetchMessageList(params);
	assert.deepEqual(
		first.messages.map((m) => m.id),
		["old1", "old2"],
	);
	assert.equal(isLocalAnswer(first), true);
	assert.deepEqual(fetched, []);
	// The hook asks again at once, without force: this time the server answers, and that is what later callers get.
	const second = await fetchMessageList(params);
	assert.deepEqual(
		second.messages.map((m) => m.id),
		["new1"],
	);
	assert.equal(isLocalAnswer(second), false);
	assert.deepEqual(fetched, [INBOX]);
	assert.equal(await fetchMessageList(params), second);

	const keptCounts = await fetchMessageCounts("mb_1");
	assert.equal(keptCounts.folders.inbox.unread, 5);
	assert.equal(isLocalAnswer(keptCounts), true);
	const serverCounts = await fetchMessageCounts("mb_1");
	assert.equal(serverCounts.folders.inbox.unread, 1);
	assert.equal(isLocalAnswer(serverCounts), false);

	await localCopySettled();
	const kept = Object.fromEntries((await rows()).map((r) => [r.url, r.body]));
	assert.deepEqual(
		kept[INBOX].messages.map((m) => m.id),
		["new1"],
	);
	assert.equal(kept[COUNTS].counts.folders.inbox.unread, 1);
});

test("a failed list request is never kept, and a search is never kept", async () => {
	await freshBrowser();
	await fetchMessageList(new URLSearchParams(INBOX.split("?")[1]));
	answers.set(`${INBOX}&q=secret`, list(["m9"]));
	await fetchMessageList(new URLSearchParams(`${INBOX.split("?")[1]}&q=secret`));
	await localCopySettled();
	assert.equal(await rows(), null);
});

test("a read mark and a counts change reach the copy; any other change to mail drops its lists and counts", async () => {
	await freshBrowser();
	const params = new URLSearchParams(INBOX.split("?")[1]);
	answers.set(INBOX, list(["m1", "m2"]));
	answers.set(COUNTS, counts(2));
	await fetchMessageList(params);
	await fetchMessageCounts("mb_1");
	save(SESSION, { user: { id: "user_a" } });

	markMessagesReadInCaches(["m1"], true);
	window.dispatchEvent(
		new CustomEvent("kite:message-counts-delta", {
			detail: { inboxUnreadDelta: -1, mailboxInboxUnreadDeltas: { mb_1: -1 } },
		}),
	);
	await localCopySettled();
	let kept = Object.fromEntries((await rows()).map((r) => [r.url, r.body]));
	assert.deepEqual(
		kept[INBOX].messages.map((m) => [m.id, m.read]),
		[
			["m1", true],
			["m2", false],
		],
	);
	assert.equal(kept[COUNTS].counts.folders.inbox.unread, 1);
	assert.equal(kept[COUNTS].counts.mailboxes[0].unread, 1);

	// A star only moves the counts.
	window.dispatchEvent(new Event("kite:message-counts-changed"));
	await localCopySettled();
	assert.deepEqual((await rows()).map((r) => r.url).sort(), [INBOX, SESSION].sort());

	// Anything else (a move, a delete, new mail): no list from before it stays.
	window.dispatchEvent(new Event("kite:messages-changed"));
	await localCopySettled();
	assert.deepEqual(
		(await rows()).map((r) => r.url),
		[SESSION],
	);
});

test("a drop waits for the answer that replaces it, so the list on screen is never missing from the copy", async () => {
	await freshBrowser();
	const params = new URLSearchParams(INBOX.split("?")[1]);
	answers.set(INBOX, list(["m1"]));
	await fetchMessageList(params);
	await localCopySettled();

	// New mail: the tab drops its lists and asks again; the answer takes a while.
	window.dispatchEvent(new Event("kite:messages-changed"));
	await new Promise((resolve) => setTimeout(resolve, 700));
	assert.deepEqual(
		(await rows()).map((r) => r.body.messages.map((m) => m.id)),
		[["m1"]],
	);
	answers.set(INBOX, list(["m2", "m1"]));
	await fetchMessageList(params, true);
	await new Promise((resolve) => setTimeout(resolve, 700));
	assert.deepEqual(
		(await rows()).map((r) => r.body.messages.map((m) => m.id)),
		[["m2", "m1"]],
	);
});

test("a change to mail also ends the hand-out of what the start read", async () => {
	await freshBrowser();
	save(INBOX, list(["m1"]));
	await localCopySettled();
	await startPage().answers;
	window.dispatchEvent(new Event("kite:messages-changed"));
	assert.equal(takeLocalAnswer(INBOX), null);
});

test("the session starts from the copy only for its own user; the server's answer is kept, and no session wipes", async () => {
	await freshBrowser();
	const session = { user: { id: "user_a", name: "Ada" }, modules: [] };
	assert.equal(localAuthMe(), null);
	assert.equal(startedFromLocalCopy(), false);

	answers.set(SESSION, session);
	assert.deepEqual(await fetchAuthMe(), session);
	save(INBOX, list(["m1"]));
	await localCopySettled();
	assert.deepEqual((await rows()).map((r) => r.url).sort(), [INBOX, SESSION].sort());

	// A row that names another user than the one signed in is not a session to start from.
	startPage();
	stored.set(SESSION_KEY, "user_b");
	stored.set(LOCAL_COPY_SETTING_KEY, "user_b");
	assert.equal(localAuthMe(), null);
	stored.set(SESSION_KEY, "user_a");
	stored.set(LOCAL_COPY_SETTING_KEY, "user_a");

	startPage();
	const { fromLocalCopy, ...started } = await localAuthMe();
	assert.deepEqual(started, { ...session, user: { ...session.user, keyboardShortcutsEnabled: undefined } });
	assert.equal(fromLocalCopy, true);
	assert.equal(startedFromLocalCopy(), true);

	// The server knows no session any more: the copy goes.
	answers.delete(SESSION);
	globalThis.fetch = async () => new Response("{}", { status: 401 });
	assert.equal(await fetchAuthMe(), null);
	await localCopySettled();
	assert.equal(await rows(), null);
});

/** The shortcuts setting a page would start with from the copy right now. */
async function startingKeys() {
	forgetLocalAnswers();
	startPage();
	return (await localAuthMe()).user.keyboardShortcutsEnabled;
}

const keysSession = (enabled) => ({ user: { id: "user_a", keyboardShortcutsEnabled: enabled } });
const SHORTCUTS = "/api/settings/shortcuts";

test("a saved shortcuts setting is what the next start from the copy has, also when the page closes at once", async () => {
	await freshBrowser();
	answers.set(SESSION, keysSession(true));
	await fetchAuthMe();
	await localCopySettled();
	assert.equal(await startingKeys(), true);

	// While the request is out nobody knows what the server saved: off, whatever was chosen.
	for (const next of [false, true]) {
		let answer;
		globalThis.fetch = () => new Promise((resolve) => (answer = resolve));
		const saving = updateShortcutsEnabled(next);
		assert.equal(await startingKeys(), false);
		answer(Response.json({ enabled: next }));
		await saving;
		// Nothing else ran: the session row in IndexedDB still says on.
		assert.equal((await rows())[0].body.user.keyboardShortcutsEnabled, true);
		assert.equal(await startingKeys(), next);
	}

	// A save that failed may have reached the server.
	globalThis.fetch = async () => Response.json({ error: "no" }, { status: 500 });
	await assert.rejects(updateShortcutsEnabled(true));
	assert.equal(await startingKeys(), false);
});

test("a shortcuts save that ends after an account switch is not kept as the next user's", async () => {
	await freshBrowser();
	let answer;
	globalThis.fetch = () => new Promise((resolve) => (answer = resolve));
	const saving = updateShortcutsEnabled(true);
	stored.set(SESSION_KEY, "user_b");
	stored.set(LOCAL_COPY_SETTING_KEY, "user_b");
	answer(Response.json({ enabled: true }));
	await saving;
	assert.equal(JSON.parse(stored.get("kite-local-mail-shortcuts")).user, "user_a");
});

test("a session answer from before the save changes nothing; a later one is followed", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
	await freshBrowser();
	answers.set(SHORTCUTS, { enabled: false });
	await updateShortcutsEnabled(false);
	answers.set(SESSION, keysSession(true));
	await fetchAuthMe();
	await localCopySettled();
	assert.equal(await startingKeys(), false);

	// Turned on again on another device, and the server says so a while later.
	t.mock.timers.setTime(1_800_000_061_000);
	await fetchAuthMe();
	assert.equal(await startingKeys(), true);
});

test("a browser that refuses to keep the shortcuts setting loses the copy, so the next start asks the server", async (t) => {
	await freshBrowser();
	answers.set(SESSION, keysSession(true));
	await fetchAuthMe();
	answers.set(SHORTCUTS, { enabled: true });
	await updateShortcutsEnabled(true);
	await localCopySettled();
	assert.equal(await startingKeys(), true);

	// The small value is refused while everything stored can still be read: the older "on" must not count.
	const { setItem } = localStorage;
	t.after(() => (localStorage.setItem = setItem));
	localStorage.setItem = (key, value) => {
		if (key === "kite-local-mail-shortcuts") throw new DOMException("full", "QuotaExceededError");
		setItem(key, value);
	};
	// The save's answer never comes: the page closes. Nothing is left to start from.
	globalThis.fetch = () => new Promise(() => {});
	void updateShortcutsEnabled(false);
	await localCopySettled();
	assert.equal(stored.has("kite-local-mail-shortcuts"), false);
	assert.equal(await rows(), null);
	forgetLocalAnswers();
	startPage();
	assert.equal(await localAuthMe(), null);
});

test("a kept off survives the wipe after a refused write, over a session copied later", async (t) => {
	await freshBrowser();
	answers.set(SHORTCUTS, { enabled: false });
	await updateShortcutsEnabled(false);
	await localCopySettled();

	const { setItem } = localStorage;
	t.after(() => (localStorage.setItem = setItem));
	localStorage.setItem = (key, value) => {
		if (key === "kite-local-mail-shortcuts") throw new DOMException("full", "QuotaExceededError");
		setItem(key, value);
	};
	globalThis.fetch = () => new Promise(() => {});
	void updateShortcutsEnabled(false);
	await localCopySettled();
	assert.equal(await rows(), null);
	// A session asked for before the save answers only now, and is copied with the old "on".
	save(SESSION, keysSession(true));
	await localCopySettled();
	forgetLocalAnswers();
	startPage();
	assert.equal((await localAuthMe()).user.keyboardShortcutsEnabled, false);
});

test("without the copy a saved shortcuts setting keeps nothing, and a wipe removes what was kept", async () => {
	await freshBrowser({ on: false });
	answers.set(SHORTCUTS, { enabled: false });
	await updateShortcutsEnabled(false);
	assert.deepEqual([...stored.keys()], [SESSION_KEY]);

	await freshBrowser();
	answers.set(SHORTCUTS, { enabled: false });
	await updateShortcutsEnabled(false);
	assert.equal(stored.has("kite-local-mail-shortcuts"), true);
	setLocalCopy(false);
	assert.equal(stored.has("kite-local-mail-shortcuts"), false);
	await localCopySettled();
});

test("a session of another user than this browser believes is signed in ends the copy", async () => {
	await freshBrowser();
	save(INBOX, list(["m1"]));
	await localCopySettled();
	globalThis.fetch = async () =>
		new Response(JSON.stringify({ user: { id: "user_b" } }), { headers: { "Content-Type": "application/json" } });
	await fetchAuthMe();
	await localCopySettled();
	assert.equal(await rows(), null);
});

test("a page that starts over as the user the server names takes that session once, without asking again", async () => {
	await freshBrowser();
	save(SESSION, { user: { id: "user_a", name: "Ada" } });
	await localCopySettled();
	startPage();
	assert.equal((await localAuthMe()).user.id, "user_a");
	cookieUser = "user_b";
	answers.set(SESSION, { user: { id: "user_b", name: "Bob" } });
	await fetchAuthMe();
	assert.equal((await localAuthMe())?.user.id, "user_b");
	assert.equal(await localAuthMe(), null);
	assert.deepEqual(fetched, [SESSION]);
});

test("an answer asked for as one user is never kept as another's, when another tab switched the account meanwhile", async () => {
	await freshBrowser();
	const params = new URLSearchParams(INBOX.split("?")[1]);
	// This tab is user A's. Its requests are on their way when another tab switches the browser to user B, who
	// keeps mail here too.
	let release;
	const held = new Promise((resolve) => (release = resolve));
	const mine = {
		[INBOX]: list(["a1"]),
		[COUNTS]: counts(3),
		[MAILBOXES]: { mailboxes: [{ id: "mb_a", localPart: "ada", signature: "A's signature" }] },
	};
	globalThis.fetch = async (url) => {
		await held;
		return new Response(JSON.stringify(mine[String(url)]), {
			headers: { "Content-Type": "application/json", "X-Kite-User": "user_a" },
		});
	};
	// A write of A's that is already waiting, too.
	save(SESSION, { user: { id: "user_a", name: "Ada" } });
	const requests = [fetchMessageList(params), fetchMessageCounts("mb_1"), fetchMailboxOptions()];
	stored.set(SESSION_KEY, "user_b");
	stored.set(LOCAL_COPY_SETTING_KEY, "user_b");
	release();
	await Promise.all(requests);
	// What this tab still does with A's mail on screen is A's as well.
	markMessagesReadInCaches(["a1"], true);
	window.dispatchEvent(
		new CustomEvent("kite:message-counts-delta", {
			detail: { inboxUnreadDelta: -1, mailboxInboxUnreadDeltas: { mb_1: -1 } },
		}),
	);
	await localCopySettled();
	assert.deepEqual((await rows()) ?? [], []);

	// B's own tab keeps B's answers; a late change of A's leaves them alone.
	const theirs = await bundleModules(
		"kite-local-copy-other-tab-",
		[["localCopySettled, saveLocalAnswer", "src/lib/local-copy/local-copy.ts"]],
		{ sourcemap: false },
	);
	theirs.saveLocalAnswer(COUNTS, counts(7), "user_b");
	await theirs.localCopySettled();
	saveLocalAnswer(COUNTS, counts(3), "user_a");
	rewriteLocalAnswers("counts", () => counts(0), "user_a");
	await localCopySettled();
	const kept = await rows();
	assert.deepEqual(
		kept.map((r) => [r.user, r.url, r.body.counts.folders.inbox.unread]),
		[["user_b", COUNTS, 7]],
	);
});

test("another open tab's drop leaves the list the mail tab kept after the change", async () => {
	await freshBrowser();
	const other = await bundleModules(
		"kite-local-copy-second-tab-",
		[["localCopySettled, dropLocalAnswers", "src/lib/local-copy/local-copy.ts"]],
		{ sourcemap: false },
	);
	save(INBOX, list(["old"]));
	save(COUNTS, counts(4));
	await localCopySettled();
	// Mail changed: a tab without a list (Settings) only drops, and writes that seconds later.
	other.dropLocalAnswers(["list", "counts"]);
	await new Promise((resolve) => setTimeout(resolve, 5));
	// Meanwhile the mail tab asked again and kept the server's new list.
	save(INBOX, list(["new", "old"]));
	await localCopySettled();
	await other.localCopySettled();
	assert.deepEqual(
		(await rows()).map((r) => [r.url, r.body.messages.map((m) => m.id)]),
		[[INBOX, ["new", "old"]]],
	);
});

test("a failed mailbox request is never kept as an account without mailboxes", async () => {
	await freshBrowser();
	globalThis.fetch = async () =>
		new Response(JSON.stringify({ error: "unavailable" }), {
			status: 503,
			headers: { "Content-Type": "application/json" },
		});
	const failed = await fetchMailboxOptions(true);
	assert.deepEqual(failed, []);
	// A page that shows the copy's mailboxes can tell it from "no mailboxes" and keeps them.
	assert.equal(isFailedMailboxList(failed), true);
	await localCopySettled();
	assert.equal(await rows(), null);

	globalThis.fetch = answerFetch;
	answers.set(MAILBOXES, { mailboxes: [{ id: "mb_1", localPart: "ada", secret: "not kept" }] });
	assert.equal(isFailedMailboxList(await fetchMailboxOptions(true)), false);
	await localCopySettled();
	const [kept] = await rows();
	assert.equal(kept.url, MAILBOXES);
	assert.equal(kept.body.mailboxes[0].id, "mb_1");
	assert.equal("secret" in kept.body.mailboxes[0], false);
});

test("turning the setting off deletes the copy even when the marker says nothing was kept", async () => {
	await freshBrowser();
	save(INBOX, list(["m1"]));
	await localCopySettled();
	// A delete that finished late in another tab took the marker with it.
	stored.delete(LOCAL_COPY_KEPT_KEY);
	setLocalCopy(false);
	await localCopySettled();
	assert.equal(await rows(), null);
	assert.equal(stored.has(LOCAL_COPY_KEPT_KEY), false);
});

test("a delete that ends after another tab's new write leaves that write's marker", async () => {
	await freshBrowser();
	save(INBOX, list(["m1"]));
	await localCopySettled();
	const real = indexedDB.deleteDatabase.bind(indexedDB);
	indexedDB.deleteDatabase = (name) => {
		// Another tab starts a new copy while this delete is on its way.
		stored.set(LOCAL_COPY_KEPT_KEY, "1");
		return real(name);
	};
	await wipeLocalCopy();
	assert.equal(stored.get(LOCAL_COPY_KEPT_KEY), "1");
});

test("a wipe a closed tab cut short reads nothing at the next start and is finished there", async () => {
	await freshBrowser();
	save(SESSION, { user: { id: "user_a" } });
	save(INBOX, list(["m1"]));
	await localCopySettled();
	// The session ended (a 401): the wipe was asked for, and the tab closed before the delete ran. The session key
	// and the setting are still there.
	stored.set(LOCAL_COPY_KEPT_KEY, LOCAL_COPY_WIPING);
	assert.equal((await rows()).length, 2);
	assert.equal(startPage(), null);
	const next = await bundleModules(
		"kite-local-copy-after-close-",
		[["localCopySettled", "src/lib/local-copy/local-copy.ts"]],
		{ sourcemap: false },
	);
	await next.localCopySettled();
	assert.equal(await rows(), null);
	assert.equal(stored.has(LOCAL_COPY_KEPT_KEY), false);
});

test("a wipe ends 'started from the copy'", async () => {
	await freshBrowser();
	save(SESSION, { user: { id: "user_a" } });
	await localCopySettled();
	startPage();
	await localAuthMe();
	assert.equal(startedFromLocalCopy(), true);
	await wipeLocalCopy();
	assert.equal(startedFromLocalCopy(), false);
});

/** What the start-up request's inline script left, answered for `user` while the browser said `believed`. */
function startRequestFor(user, believed = user) {
	const parts = [
		{ url: SESSION, body: { user: { id: user, name: user }, modules: [] } },
		{ url: MAILBOXES, body: { mailboxes: [{ id: "mb_1", localPart: user, signature: `Signed, ${user}` }] } },
		{ url: INBOX, body: list([`mail of ${user}`]) },
		{ url: COUNTS, body: counts(3) },
	].map((part) => ({ ...part, status: 200 }));
	window[START_GLOBAL] = {
		at: performance.now(),
		user: believed,
		urls: parts.map((part) => part.url),
		response: Promise.resolve({ parts }),
	};
}

/** What a page asks for while it starts, the session check first as the app does, or all at once. */
async function startApp(sessionFirst) {
	const params = new URLSearchParams(INBOX.split("?")[1]);
	const session = fetchAuthMe();
	if (sessionFirst) await session;
	const [mailboxes, messages, unread] = await Promise.all([
		fetchMailboxOptions(),
		fetchMessageList(params),
		fetchMessageCounts("mb_1"),
	]);
	return { session: await session, mailboxes, messages, unread };
}

/** The server as user B's session sees it. */
function answerAsUserB() {
	cookieUser = "user_b";
	answers.set(SESSION, { user: { id: "user_b", name: "Bo" }, modules: [] });
	answers.set(MAILBOXES, { mailboxes: [{ id: "mb_b", localPart: "bo" }] });
	answers.set(INBOX, list(["b1"]));
	answers.set(COUNTS, counts(1));
}

for (const sessionFirst of [true, false]) {
	const order = sessionFirst ? "session check first" : "all at once";

	test(`a start-up answer for user A is neither kept nor shown as user B's after another tab switched (${order})`, async () => {
		// B keeps mail here. This tab loaded as A: its start-up request was answered before any code ran, and then
		// another tab switched the browser to B.
		await freshBrowser({ user: "user_b" });
		startRequestFor("user_a");
		answerAsUserB();
		const shown = await startApp(sessionFirst);
		await localCopySettled();
		assert.equal(JSON.stringify(shown).includes("user_a"), false);
		assert.equal(shown.session.user.id, "user_b");
		assert.equal(shown.messages.messages[0].id, "b1");
		const kept = (await rows()) ?? [];
		assert.equal(JSON.stringify(kept).includes("user_a"), false);
		assert.deepEqual(kept.map((r) => r.url).sort(), [SESSION, MAILBOXES, INBOX, COUNTS].sort());
		assert.ok(kept.every((r) => r.user === "user_b"));
	});

	test(`a session cookie another tab changed before the session key: nothing is kept under the old name (${order})`, async () => {
		// The key still says A (the other tab closed before it changed it), but every answer is B's.
		await freshBrowser({ user: "user_a" });
		startRequestFor("user_b", "user_a");
		answerAsUserB();
		await startApp(sessionFirst);
		await localCopySettled();
		assert.deepEqual((await rows()) ?? [], []);
		// The parts were not handed out: they do not name the user this browser believes is signed in.
		assert.deepEqual([...new Set(fetched)].sort(), [SESSION, MAILBOXES, INBOX, COUNTS].sort());
		// Still nothing later on this page, until a session check agrees with the browser again.
		save(INBOX, list(["b2"]));
		saveLocalAnswer(COUNTS, counts(9), localCopyUser());
		await localCopySettled();
		assert.deepEqual((await rows()) ?? [], []);
		cookieUser = "user_a";
		answers.set(SESSION, { user: { id: "user_a", name: "Ada" }, modules: [] });
		await fetchAuthMe();
		save(INBOX, list(["a1"]));
		await localCopySettled();
		assert.deepEqual((await rows()).map((r) => r.url).sort(), [SESSION, INBOX].sort());
	});
}

const ALL_INBOX = INBOX.replace("&mailboxId=mb_1", "");
const ALL_COUNTS = "/api/messages/counts";
/** Every request besides the session check whose answer is kept, as a running page sends it. */
const RUNNING_REQUESTS = {
	"the All mailboxes list": () => fetchMessageList(new URLSearchParams(ALL_INBOX.split("?")[1])),
	"one mailbox's list": () => fetchMessageList(new URLSearchParams(INBOX.split("?")[1])),
	"the All mailboxes counts": () => fetchMessageCounts(null),
	"one mailbox's counts": () => fetchMessageCounts("mb_1"),
	"the mailboxes": () => fetchMailboxOptions(true),
};

for (const [name, ask] of Object.entries(RUNNING_REQUESTS)) {
	test(`a running page never keeps ${name} of another user, when the tab that switched the account closed halfway`, async () => {
		await freshBrowser();
		save(SESSION, { user: { id: "user_a", name: "Ada" } });
		save(INBOX, list(["a1"]));
		await localCopySettled();
		assert.equal((await rows()).length, 2);
		// The other tab changed the cookie and closed before it changed the session key; no session check follows.
		answerAsUserB();
		answers.set(ALL_INBOX, list(["b1", "b2"]));
		answers.set(ALL_COUNTS, counts(2));
		await ask();
		// What the page then does with the mail on screen is not kept either.
		markMessagesReadInCaches(["b1"], true);
		window.dispatchEvent(
			new CustomEvent("kite:message-counts-delta", {
				detail: { inboxUnreadDelta: -1, mailboxInboxUnreadDeltas: { mb_1: -1 } },
			}),
		);
		await localCopySettled();
		// The copy ended with the first answer that named the other user, so the next start has nothing to show.
		assert.deepEqual((await rows()) ?? [], []);
		startPage();
		assert.equal(await takeLocalAnswer(ALL_INBOX), null);
		assert.equal(await takeLocalAnswer(INBOX), null);
	});
}

test("an answer that does not name its user is not kept, and leaves what is kept", async () => {
	await freshBrowser();
	save(COUNTS, counts(1));
	await localCopySettled();
	globalThis.fetch = async () =>
		new Response(JSON.stringify(list(["m1"])), { headers: { "Content-Type": "application/json" } });
	await fetchMessageList(new URLSearchParams(INBOX.split("?")[1]));
	await localCopySettled();
	assert.deepEqual(
		(await rows()).map((r) => r.url),
		[COUNTS],
	);
});

test("a write that finds a wipe another tab never finished removes the old rows before it writes", async () => {
	await freshBrowser();
	save(INBOX, list(["old"]));
	await localCopySettled();
	stored.set(LOCAL_COPY_KEPT_KEY, LOCAL_COPY_WIPING);
	save(COUNTS, counts(2));
	await localCopySettled();
	assert.deepEqual(
		(await rows()).map((r) => r.url),
		[COUNTS],
	);
	assert.equal(stored.get(LOCAL_COPY_KEPT_KEY), "1");
});

test("a read mark in a list asked for as one user stays theirs after the counts were asked for as another", async () => {
	await freshBrowser();
	answers.set(INBOX, list(["a1"]));
	answers.set(COUNTS, counts(1));
	await fetchMessageList(new URLSearchParams(INBOX.split("?")[1]));
	await localCopySettled();
	stored.set(SESSION_KEY, "user_b");
	stored.set(LOCAL_COPY_SETTING_KEY, "user_b");
	// The tab took the other account itself: as user A's its requests would wait.
	settleTabAccount("user_b");
	await fetchMessageCounts("mb_1");
	markMessagesReadInCaches(["a1"], true);
	await localCopySettled();
	assert.deepEqual(
		(await rows()).map((r) => [r.user, r.url]),
		[["user_b", COUNTS]],
	);
});

test("a realtime notice before the list was asked for does not end the start from the copy", async () => {
	await freshBrowser();
	save(INBOX, list(["m1"]));
	await localCopySettled();
	startPage();
	// The socket opened: it says so every time, whether or not anything changed.
	window.dispatchEvent(new CustomEvent("kite:messages-changed", { detail: { realtime: true } }));
	const shown = await fetchMessageList(new URLSearchParams(INBOX.split("?")[1]));
	assert.equal(isLocalAnswer(shown), true);
	assert.equal(shown.messages[0].id, "m1");
});
