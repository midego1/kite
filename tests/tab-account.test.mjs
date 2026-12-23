import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

// A tab shows one account; the session cookie is the whole browser's. What the tab does once they differ.

const KEY = "kite-session-user";
const store = () => {
	const items = new Map();
	return {
		items,
		getItem: (key) => items.get(key) ?? null,
		setItem: (key, value) => items.set(key, String(value)),
		removeItem: (key) => items.delete(key),
	};
};
const listeners = new Map();
const went = [];
const dispatched = [];
const page = { composer: false };
globalThis.localStorage = store();
globalThis.sessionStorage = store();
globalThis.document = {
	querySelector: (selector) => (page.composer && selector === "[data-compose-sheet]" ? {} : null),
	addEventListener: () => {},
	documentElement: { classList: { remove() {} } },
};
globalThis.window = {
	location: {
		pathname: "/inbox/msg_1",
		search: "",
		reload: () => went.push("reload"),
		replace: (url) => went.push(url),
		assign: (url) => went.push(`assign ${url}`),
	},
	addEventListener: (type, listener) => listeners.set(type, [...(listeners.get(type) ?? []), listener]),
	removeEventListener: () => {},
	dispatchEvent: (event) => {
		dispatched.push(event);
		for (const listener of listeners.get(event.type) ?? []) listener(event);
		return true;
	},
	setTimeout,
	clearTimeout,
	localStorage: globalThis.localStorage,
};

const kite = await bundleModules("kite-tab-account-", [
	[
		"authFetch, checkSessionUser, clearClientSessionKey, confirmSessionUser, setClientSessionKey",
		"src/lib/auth/client.ts",
	],
	["fetchAuthMe", "src/lib/auth/me-client.ts"],
	["requestUndoSend", "src/components/compose/undo-send-client.ts"],
	["requestSendNow", "src/components/compose/send-now-client.ts"],
	["flushLayoutSave, queueLayoutSave, startLayoutSync, stopLayoutSync", "src/components/layout-preferences-client.ts"],
	[
		"beginUnfinishedWork, checkTabAccount, hasAccountMoved, settleTabAccount, startAsKeptAccount, tabAccount, tabAccountState, tabAccountView, trackWrite, untilSameAccount",
		"src/lib/auth/tab-account.ts",
	],
	["landingPathForOtherAccount, recentReloads, savedTexts", "src/lib/auth/tab-account-utils.ts"],
	["EXPECTED_USER_HEADER", "src/lib/auth/client-utils.ts"],
	["isTimeZoneChange", "src/components/auth/auth-guard-utils.ts"],
]);

/** Another tab writes the session key: this tab gets the storage event. */
function otherTabSets(user) {
	if (user === null) localStorage.removeItem(KEY);
	else localStorage.setItem(KEY, user);
	for (const listener of listeners.get("storage") ?? []) listener({ key: KEY });
}

/** The server: answers for whoever the cookie names, and refuses a request that expected somebody else. */
const server = { cookie: "a", requests: [], sessionCheck: null };
globalThis.fetch = async (input, init = {}) => {
	const url = String(input);
	const expected = new Headers(init.headers).get(kite.EXPECTED_USER_HEADER);
	const refused = !server.cookie || (expected && expected !== server.cookie);
	if (url === "/api/auth/me" && server.sessionCheck) return server.sessionCheck();
	server.requests.push({ url, method: init.method ?? "GET", expected, refused: !!refused });
	if (refused) return Response.json({ error: "Unauthorized" }, { status: 401 });
	if (url === "/api/auth/me") return Response.json({ user: { id: server.cookie } });
	return Response.json({ of: server.cookie }, { headers: { "X-Kite-User": server.cookie } });
};
const turn = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
	page.composer = false;
	window.location.pathname = "/inbox/msg_1";
	sessionStorage.items.clear();
	localStorage.setItem(KEY, "a");
	server.cookie = "a";
	server.sessionCheck = null;
	kite.settleTabAccount("a");
	went.length = 0;
	dispatched.length = 0;
	server.requests.length = 0;
});

test("another tab's switch loads this tab again, without the old account's message in the address", () => {
	otherTabSets("b");
	assert.deepEqual(went, ["/inbox"]);
	// Whatever else is announced, it goes once.
	kite.checkTabAccount();
	otherTabSets("b");
	assert.deepEqual(went, ["/inbox"]);
});

test("a sign-out in another tab loads the same address, whose guard goes to sign-in", () => {
	otherTabSets(null);
	assert.deepEqual(went, ["reload"]);
});

test("nothing happens while the account stays the same, before one is known, or on a public page", () => {
	otherTabSets("a");
	otherTabSets("legacy-session");
	kite.settleTabAccount(null);
	otherTabSets("b");
	localStorage.setItem(KEY, "a");
	kite.settleTabAccount("a");
	window.location.pathname = "/login";
	otherTabSets("b");
	assert.deepEqual(went, []);
	assert.equal(kite.tabAccountState(), "same");
});

test("a browser that keeps no session key is not signed out by its absence", () => {
	localStorage.removeItem(KEY);
	kite.settleTabAccount("a");
	assert.equal(kite.hasAccountMoved(), false);
});

test("an open composer keeps the tab until its account is back, or it is closed", async () => {
	page.composer = true;
	otherTabSets("b");
	server.cookie = "b";
	assert.equal(kite.tabAccountState(), "held");
	assert.deepEqual(went, []);

	// A send is refused here and never leaves; a draft save and a read wait.
	const send = await kite.authFetch("/api/send", { method: "POST", body: "{}" });
	assert.equal(send.status, 409);
	assert.equal((await send.json()).code, "ACCOUNT_CHANGED");
	const saved = kite.authFetch("/api/drafts/d1", { method: "PATCH", body: "{}", waitForAccount: true });
	const read = kite.authFetch("/api/messages");
	await turn();
	assert.deepEqual(server.requests, []);

	server.cookie = "a";
	otherTabSets("a");
	assert.equal(kite.tabAccountState(), "same");
	assert.equal((await (await saved).json()).of, "a");
	assert.equal((await (await read).json()).of, "a");
	assert.deepEqual(went, []);

	otherTabSets("b");
	page.composer = false;
	kite.checkTabAccount();
	assert.deepEqual(went, ["/inbox"]);
});

test("an upload keeps the tab, and a write on its way is answered before the tab goes", async () => {
	const end = kite.beginUnfinishedWork();
	otherTabSets("b");
	assert.equal(kite.tabAccountState(), "held");
	let answer;
	const write = kite.trackWrite(new Promise((resolve) => (answer = resolve)));
	end();
	end();
	kite.checkTabAccount();
	assert.equal(kite.tabAccountState(), "waiting");
	answer();
	await write;
	kite.checkTabAccount();
	assert.deepEqual(went, ["/inbox"]);
});

test("a request that meets another account's cookie is refused, and the half-finished switch is completed", async () => {
	page.composer = true;
	server.cookie = "b";
	const send = await kite.authFetch("/api/send", { method: "POST", body: "{}" });
	assert.equal(send.status, 409);
	assert.equal(server.requests[0].refused, true);
	assert.equal(localStorage.getItem(KEY), "b");
	assert.equal(kite.tabAccountState(), "held");
});

test("requests refused together ask once who is signed in, and none of them signs the browser out", async () => {
	server.cookie = "b";
	let checks = 0;
	server.sessionCheck = async () => {
		checks += 1;
		await turn();
		return Response.json({ user: { id: "b" } });
	};
	void kite.authFetch("/api/messages");
	void kite.authFetch("/api/messages/counts");
	await turn();
	await turn();
	await turn();
	assert.equal(checks, 1);
	assert.equal(localStorage.getItem(KEY), "b");
	assert.deepEqual(went, ["/inbox"]);
});

test("a refusal nobody can explain (offline, or the page is being left) does not end the session", async () => {
	server.cookie = "b";
	server.sessionCheck = () => Promise.reject(new TypeError("Failed to fetch"));
	assert.equal((await kite.authFetch("/api/messages")).status, 401);
	assert.equal(localStorage.getItem(KEY), "a");
	assert.deepEqual(went, []);
});

test("a session that ended does not take an open composer to sign-in; without one it goes there", async () => {
	page.composer = true;
	server.cookie = null;
	// Everything asked for waits for the account, the very request that found out included.
	const read = kite.authFetch("/api/messages");
	const save = kite.authFetch("/api/drafts/d1", { method: "PATCH", body: "{}", waitForAccount: true });
	await turn();
	assert.deepEqual(went, []);
	assert.deepEqual(kite.tabAccountView(), { state: "held", signedOut: true, heldSend: false });
	const send = await kite.authFetch("/api/send", { method: "POST", body: "{}" });
	assert.equal((await send.json()).error, "Nothing was saved or sent: you are signed out.");

	server.cookie = "a";
	otherTabSets("a");
	assert.equal((await (await read).json()).of, "a");
	assert.equal((await (await save).json()).of, "a");

	page.composer = false;
	server.cookie = null;
	await kite.authFetch("/api/messages");
	assert.deepEqual(went, ["assign /login"]);
});

test("the session check corrects a stale key at the start, and never answers a running tab with another account", async () => {
	localStorage.setItem(KEY, "a");
	kite.settleTabAccount(null);
	server.cookie = "b";
	assert.equal((await kite.fetchAuthMe()).user.id, "b");
	assert.equal(localStorage.getItem(KEY), "b");
	assert.equal(kite.tabAccount(), "b");
	assert.deepEqual(went, []);

	server.cookie = "a";
	await assert.rejects(kite.fetchAuthMe());
	assert.deepEqual(went, ["/inbox"]);
});

test("an answer from before another tab's switch does not put the old key back", () => {
	kite.settleTabAccount(null);
	localStorage.setItem(KEY, "b");
	kite.confirmSessionUser("a", "a");
	assert.equal(localStorage.getItem(KEY), "b");
});

test("signing in, switching and signing out in this tab reload nothing", () => {
	kite.setClientSessionKey("b");
	assert.equal(kite.tabAccount(), "b");
	kite.clearClientSessionKey();
	assert.equal(kite.tabAccount(), null);
	kite.setClientSessionKey("a");
	kite.checkTabAccount();
	assert.deepEqual(went, []);
});

test("a tab that keeps meeting another account stops loading itself", () => {
	for (let round = 0; round < 8; round++) {
		localStorage.setItem(KEY, "a");
		kite.settleTabAccount("a");
		otherTabSets("b");
	}
	assert.equal(went.length, 4);
	assert.equal(kite.tabAccountState(), "stuck");
	assert.deepEqual(kite.recentReloads("[1000,50000]", 60_000), [50_000]);
	assert.deepEqual(kite.recentReloads("no json", 0), []);
});

test("only the same user's new time zone reloads a tab, not the key a sign-in clears and rewrites", () => {
	const kept = (userId, timeZone) => JSON.stringify({ userId, timeZone });
	assert.equal(kite.isTimeZoneChange(kept("a", null), kept("a", "Asia/Tokyo")), true);
	assert.equal(kite.isTimeZoneChange(kept("a", null), null), false);
	assert.equal(kite.isTimeZoneChange(null, kept("b", null)), false);
	assert.equal(kite.isTimeZoneChange(kept("a", null), kept("b", null)), false);
	assert.equal(kite.isTimeZoneChange("damaged", "damaged"), false);
});

test("the address another account starts from keeps the page and drops what belongs to the old one", () => {
	const cases = {
		"/inbox/msg_1": "/inbox",
		"/sent": "/sent",
		"/folders/f1/msg_1": "/inbox",
		"/settings/inbox": "/settings/inbox",
		"/settings/mailboxes/m1": "/settings/mailboxes",
		"/drive/f/x": "/drive",
		"/compose": "/inbox",
		"/calendar": "/calendar",
		"/": "/inbox",
	};
	for (const [from, to] of Object.entries(cases)) assert.equal(kite.landingPathForOtherAccount(from), to, from);
});

test("a save that finds the session ended keeps the tab by itself, also when the composer has closed", async () => {
	page.composer = true;
	server.cookie = null;
	const save = kite.authFetch("/api/drafts/d1", { method: "PATCH", body: "{}", waitForAccount: true });
	page.composer = false;
	await turn();
	assert.equal(kite.tabAccountState(), "held");
	server.cookie = "a";
	otherTabSets("a");
	assert.equal((await (await save).json()).of, "a");
	// Saved: nothing is unfinished any more.
	otherTabSets("b");
	assert.deepEqual(went, ["/inbox"]);
});

test("a session check that finds nobody says so, and one that finds this user again ends it", async () => {
	page.composer = true;
	server.cookie = null;
	await assert.rejects(kite.fetchAuthMe());
	assert.deepEqual(kite.tabAccountView(), { state: "held", signedOut: true, heldSend: false });
	assert.equal(localStorage.getItem(KEY), null);
	server.cookie = "a";
	assert.equal((await kite.fetchAuthMe()).user.id, "a");
	assert.equal(kite.tabAccountState(), "same");
	assert.equal(localStorage.getItem(KEY), "a");
});

test("a sign-out in another tab is not undone by a cookie the server never heard was given up", async () => {
	page.composer = true;
	otherTabSets(null);
	await kite.checkSessionUser();
	assert.equal(kite.tabAccountState(), "held");
	assert.equal(localStorage.getItem(KEY), null);
	// Once the server agreed, its word that the user is back counts.
	server.cookie = null;
	await kite.checkSessionUser();
	server.cookie = "a";
	await kite.checkSessionUser();
	assert.equal(kite.tabAccountState(), "same");
});

test("the notice changes from another account to signed out while the tab waits", () => {
	page.composer = true;
	otherTabSets("b");
	assert.equal(kite.tabAccountView().signedOut, false);
	otherTabSets(null);
	assert.equal(kite.tabAccountView().signedOut, true);
});

test("a page drawn from mail kept in this browser starts over in place when the session is another user's", async () => {
	kite.settleTabAccount(null);
	kite.startAsKeptAccount("a");
	server.cookie = "b";
	let answered = false;
	void kite.authFetch("/api/messages?mailboxId=of-a").then(() => (answered = true));
	await turn();
	await turn();
	assert.equal(kite.tabAccount(), "b");
	assert.equal(localStorage.getItem(KEY), "b");
	assert.deepEqual(went, []);
	const started = dispatched.filter((event) => event.type === "kite:auth-session-changed");
	assert.deepEqual(
		started.map((event) => event.detail),
		[{ authenticated: true, startOver: true }],
	);
	// What the old page asked for is not asked again in the new user's name.
	assert.equal(answered, false);
	assert.deepEqual(
		server.requests.filter(({ url }) => url.startsWith("/api/messages")).map(({ expected }) => expected),
		["a"],
	);
});

test("a kept page whose user the server confirmed is a running tab like any other", async () => {
	kite.settleTabAccount(null);
	kite.startAsKeptAccount("a");
	await kite.fetchAuthMe();
	server.cookie = "b";
	void kite.authFetch("/api/messages");
	await turn();
	assert.deepEqual(went, ["/inbox"]);
	assert.equal(kite.tabAccount(), "a");
});

test("a refusal of the account a tab left does not end the session it has now", async () => {
	let refuse;
	const real = globalThis.fetch;
	globalThis.fetch = () => new Promise((resolve) => (refuse = () => resolve(new Response("{}", { status: 401 }))));
	void kite.authFetch("/api/messages");
	globalThis.fetch = real;
	kite.setClientSessionKey("b");
	refuse();
	await turn();
	assert.equal(localStorage.getItem(KEY), "b");
	assert.deepEqual(went, []);
});

test("what waits for one account is dropped, not done, when the tab itself takes another", async () => {
	page.composer = true;
	otherTabSets("b");
	const save = kite.authFetch("/api/drafts/d1", { method: "PATCH", body: "{}", waitForAccount: true });
	const stop = new AbortController();
	const waiting = kite.untilSameAccount(stop.signal, "a");
	await turn();
	server.cookie = "b";
	kite.setClientSessionKey("b");
	assert.equal(await Promise.race([save, turn()]), undefined);
	assert.deepEqual(server.requests, []);
	stop.abort(new Error("stopped"));
	await assert.rejects(waiting, /stopped/);
	page.composer = false;
	otherTabSets("a");
	assert.deepEqual(went, ["/inbox"]);
});

const heldFor = (ms) => ({ messageId: "msg_1", until: Date.now() + ms, snapshot: {} });

test("Undo after a switch is done on the way back, and Send now says nothing that is no longer true", async () => {
	const end = kite.beginUnfinishedWork(true);
	server.cookie = "b";
	assert.deepEqual(await kite.requestSendNow("msg_1"), { ok: false, error: null, failed: false });
	assert.deepEqual(kite.tabAccountView(), { state: "held", signedOut: false, heldSend: true });
	const undo = kite.requestUndoSend(heldFor(5_000));
	await turn();
	assert.deepEqual(
		server.requests.filter(({ url, refused }) => !refused && url !== "/api/auth/me"),
		[],
	);
	const answer = globalThis.fetch;
	globalThis.fetch = async (input, init) =>
		input === "/api/send/undo" ? Response.json({ draftId: "msg_1" }) : answer(input, init);
	server.cookie = "a";
	otherTabSets("a");
	assert.deepEqual(await undo, { draftId: "msg_1" });
	globalThis.fetch = answer;
	end();
	assert.deepEqual(went, []);
});

test("an Undo that waits past the message's time ends without a word, and a real refusal keeps its own", async () => {
	const end = kite.beginUnfinishedWork(true);
	otherTabSets("b");
	assert.deepEqual(await kite.requestUndoSend(heldFor(30)), { error: null, gone: true });
	otherTabSets("a");
	end();
	const answer = globalThis.fetch;
	for (const [status, gone] of [
		[409, true],
		[404, true],
		[503, false],
	]) {
		globalThis.fetch = async () => Response.json({ error: "No" }, { status });
		assert.deepEqual(await kite.requestUndoSend(heldFor(5_000)), { error: "No", gone });
	}
	globalThis.fetch = answer;
});

test("a field whose text was saved is no unfinished work; one changed since is", async () => {
	assert.deepEqual([...kite.savedTexts(JSON.stringify({ name: " Ann ", limits: [3, true, null] }))], ["Ann", "3"]);
	const form = new FormData();
	form.set("title", "Agenda");
	assert.deepEqual([...kite.savedTexts(form)], ["Agenda"]);
	assert.equal(kite.savedTexts("no json").size + kite.savedTexts(null).size, 0);
});

test("the layout is asked for and saved only as this tab's own account", async () => {
	const answer = globalThis.fetch;
	const layouts = { a: "de", b: "fr" };
	const saves = [];
	globalThis.fetch = async (input, init = {}) => {
		if (input !== "/api/settings/layout") return answer(input, init);
		const expected = new Headers(init.headers).get(kite.EXPECTED_USER_HEADER);
		if (expected !== null && expected !== server.cookie) return new Response("{}", { status: 401 });
		if (init.method === "PATCH") saves.push([server.cookie, JSON.parse(init.body).layout]);
		return Response.json({ ready: true, layout: { translateNever: [layouts[server.cookie]] } });
	};
	const never = () => localStorage.getItem("kite-translate-never");
	try {
		page.composer = true;
		await kite.startLayoutSync("a");
		assert.equal(never(), "de");
		// A half-finished switch, found out by the load itself.
		server.cookie = "b";
		await kite.startLayoutSync("a");
		await turn();
		assert.equal(never(), "de");
		assert.equal(kite.tabAccountState(), "held");
		kite.queueLayoutSave({ density: "compact" });
		await kite.flushLayoutSave();
		assert.deepEqual(saves, []);
		localStorage.setItem("kite-translate-never", "fr");
		server.cookie = "a";
		otherTabSets("a");
		await kite.startLayoutSync("a");
		assert.equal(never(), "de");
		assert.deepEqual(saves, [["a", { density: "compact" }]]);
	} finally {
		globalThis.fetch = answer;
		kite.stopLayoutSync();
	}
});
