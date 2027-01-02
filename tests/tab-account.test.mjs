import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";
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
const addresses = [];
globalThis.window = {
	history: { replaceState: (_state, _title, url) => addresses.push(url) },
	location: {
		pathname: "/inbox/msg_1",
		search: "",
		reload: () => went.push("reload"),
		replace: (url) => went.push(url),
		assign: (url) => went.push(`assign ${url}`),
	},
	addEventListener: (type, listener) => listeners.set(type, [...(listeners.get(type) ?? []), listener]),
	removeEventListener: (type, listener) =>
		listeners.set(
			type,
			(listeners.get(type) ?? []).filter((known) => known !== listener),
		),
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
	["logoutClientSession", "src/lib/auth/logout.ts"],
	["applyMigrations", "src/components/migration-apply.ts"],
	["requestUndoSend, settledSendStatus", "src/components/compose/undo-send-client.ts"],
	["requestSendNow", "src/components/compose/send-now-client.ts"],
	["flushLayoutSave, queueLayoutSave, startLayoutSync, stopLayoutSync", "src/components/layout-preferences-client.ts"],
	[
		"beginUnfinishedWork, checkTabAccount, hasAccountMoved, loadSignedInAccount, settleTabAccount, startAsKeptAccount, tabAccount, tabAccountState, tabAccountView, trackWrite, untilSameAccount",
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

/** The person signs out in another tab; the server never hears of it (offline). */
async function otherTabSignsOutOffline() {
	const answer = globalThis.fetch;
	globalThis.fetch = () => Promise.reject(new TypeError("Failed to fetch"));
	await kite.logoutClientSession();
	globalThis.fetch = answer;
	const left = new Map(localStorage.items);
	// This tab is another one, which showed the account all along.
	localStorage.setItem(KEY, "a");
	kite.settleTabAccount("a");
	localStorage.items.clear();
	for (const [key, value] of left) localStorage.setItem(key, value);
	otherTabSets(null);
}

/** The server: answers for whoever the cookie names, and refuses a request that expected somebody else. */
const server = { cookie: "a", requests: [], sessionCheck: null, strays: 0 };
globalThis.fetch = async (input, init = {}) => {
	const url = String(input);
	const expected = new Headers(init.headers).get(kite.EXPECTED_USER_HEADER);
	const stray = url !== "/api/auth/me" && server.strays > 0;
	if (stray) server.strays -= 1;
	const refused = stray || !server.cookie || (expected && expected !== server.cookie);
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
	localStorage.items.clear();
	localStorage.setItem(KEY, "a");
	server.cookie = "a";
	server.sessionCheck = null;
	server.strays = 0;
	kite.settleTabAccount("a");
	went.length = 0;
	addresses.length = 0;
	dispatched.length = 0;
	server.requests.length = 0;
});

// A tab left waiting looks again every half second, which would keep the test process running.
after(() => {
	localStorage.setItem(KEY, "a");
	kite.settleTabAccount("a");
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

/** What became of a promise after a while: "never" is what is asked for an account this tab signed out of. */
const outcome = (promise) => Promise.race([promise.catch((error) => error), turn().then(() => "never")]);

test("after a sign-out here nothing is asked for without an account, and nothing loads sign-in again", async () => {
	const answer = globalThis.fetch;
	globalThis.fetch = (url, init) => {
		if (url === "/api/auth/logout") server.cookie = null;
		return url === "/api/auth/logout" ? Promise.resolve(Response.json({ ok: true })) : answer(url, init);
	};
	assert.equal(await kite.logoutClientSession(), "signed-out");
	globalThis.fetch = answer;
	server.requests.length = 0;
	const stop = new AbortController();
	const asked = [
		kite.authFetch("/api/external-accounts"),
		kite.authFetch("/api/messages/bulk", { method: "POST", body: "{}" }),
		kite.authFetch("/api/drafts/d1", { method: "PATCH", body: "{}", waitForAccount: true }),
	];
	const stopped = kite.authFetch("/api/messages", { signal: stop.signal });
	assert.deepEqual(await Promise.all(asked.map(outcome)), ["never", "never", "never"]);
	stop.abort(new Error("stopped"));
	await assert.rejects(stopped, /stopped/);
	assert.deepEqual(server.requests, []);
	// Who only wants to know whether anyone is signed in is answered, and that takes the page nowhere.
	assert.equal(await kite.fetchAuthMe(), null);
	assert.equal((await kite.authFetch("/api/agent/availability", { redirectOnUnauthorized: false })).status, 401);
	assert.deepEqual(went, []);

	// Signed in again, as somebody else: a clean start, which what was asked for before has no part in.
	server.cookie = "b";
	kite.setClientSessionKey("b");
	assert.equal((await (await kite.authFetch("/api/messages")).json()).of, "b");
	assert.deepEqual(await Promise.all(asked.map(outcome)), ["never", "never", "never"]);
	assert.deepEqual(
		server.requests.filter(({ expected }) => expected).map(({ url, expected }) => `${url} ${expected}`),
		["/api/messages b"],
	);
	// And its session can end like any other.
	server.cookie = null;
	await kite.authFetch("/api/messages");
	assert.deepEqual(went, ["assign /login"]);
});

test("a refusal from before the page knew its account reloads no sign-in page, and ends no session begun since", async () => {
	kite.settleTabAccount(null);
	const answer = globalThis.fetch;
	const refuse = [];
	globalThis.fetch = (url, init) =>
		refuse.length < 2
			? new Promise((resolve) => refuse.push(() => resolve(Response.json({}, { status: 401 }))))
			: answer(url, init);
	void kite.authFetch("/api/messages/counts");
	const read = kite.authFetch("/api/messages");
	// The guard found nobody signed in and went to sign-in by itself.
	window.location.pathname = "/login";
	refuse[0]();
	await turn();
	assert.deepEqual(went, []);
	assert.equal(localStorage.getItem(KEY), null);

	server.cookie = "b";
	kite.setClientSessionKey("b");
	window.location.pathname = "/inbox";
	refuse[1]();
	assert.equal((await (await read).json()).of, "b");
	globalThis.fetch = answer;
	assert.equal(localStorage.getItem(KEY), "b");
	assert.deepEqual(went, []);
});

test("a session that ended does not take a running upload to sign-in either", async () => {
	const end = kite.beginUnfinishedWork();
	server.cookie = null;
	void kite.authFetch("/api/messages");
	await turn();
	assert.deepEqual(went, []);
	assert.equal(kite.tabAccount(), "a");
	assert.deepEqual(kite.tabAccountView(), { state: "held", signedOut: true, heldSend: false });
	end();
});

/** Holds back every sign-out and read of the mail list; `outs` and `reads` answer them, in the order they left. */
function holdAnswers(t) {
	const answer = globalThis.fetch;
	const held = { outs: [], reads: [] };
	globalThis.fetch = (url, init) => {
		const list = { "/api/auth/logout": held.outs, "/api/messages": held.reads }[url];
		if (!list) return answer(url, init);
		return new Promise((resolve, reject) => list.push({ resolve, reject }));
	};
	t.after(() => (globalThis.fetch = answer));
	return held;
}
const unauthorized = () => Response.json({}, { status: 401 });

test("a refused request that waits for the sign-out can still be stopped, and the sign-out goes on", async (t) => {
	const { outs, reads } = holdAnswers(t);
	const stop = new AbortController();
	const read = kite.authFetch("/api/messages", { signal: stop.signal });
	const leaving = kite.logoutClientSession();
	await turn();
	server.cookie = null;
	reads[0].resolve(unauthorized());
	assert.equal(await outcome(read), "never");
	stop.abort(new Error("stopped"));
	assert.equal((await outcome(read)).message, "stopped");
	assert.deepEqual(went, []);
	outs[0].resolve(Response.json({ ok: true }));
	assert.equal(await leaving, "signed-out");
	assert.deepEqual(went, []);
});

test("a second sign-out that fails first does not hide the one still on its way", async (t) => {
	const { outs, reads } = holdAnswers(t);
	const read = kite.authFetch("/api/messages");
	const first = kite.logoutClientSession();
	const second = kite.logoutClientSession();
	await turn();
	outs[1].reject(new TypeError("Failed to fetch"));
	assert.equal(await second, "signed-in");
	server.cookie = null;
	reads[0].resolve(unauthorized());
	assert.equal(await outcome(read), "never");
	assert.deepEqual(went, []);
	outs[0].resolve(Response.json({ ok: true }));
	assert.equal(await first, "signed-out");
	assert.equal(await outcome(read), "never");
	assert.deepEqual(went, []);
});

for (const { name, remaining, result } of [
	{ name: "nobody", remaining: null, result: "signed-out" },
	{ name: "the next account", remaining: "b", result: "switched" },
]) {
	test(`mail refused before the sign-out is answered loads nothing: then ${name} is signed in`, async () => {
		const answer = globalThis.fetch;
		let signedOut;
		let refuse;
		globalThis.fetch = (url, init) => {
			if (url === "/api/auth/logout") return new Promise((resolve) => (signedOut = resolve));
			if (url !== "/api/messages") return answer(url, init);
			return new Promise((resolve) => (refuse = () => resolve(Response.json({}, { status: 401 }))));
		};
		const read = kite.authFetch("/api/messages");
		const leaving = kite.logoutClientSession();
		await turn();
		server.cookie = remaining;
		refuse();
		await turn();
		assert.deepEqual(went, []);
		signedOut(Response.json({ ok: true, ...(remaining ? { userId: remaining } : {}) }));
		assert.equal(await leaving, result);
		globalThis.fetch = answer;
		assert.equal(await outcome(read), "never");
		assert.equal(kite.tabAccount(), remaining);
		assert.equal(localStorage.getItem(KEY), remaining);
		assert.deepEqual(went, []);
	});
}

test("a session that ended takes the page to sign-in once, however much is refused, and ends the kite's return", async () => {
	sessionStorage.setItem("kite-reload-flight", String(Date.now()));
	server.cookie = null;
	void kite.authFetch("/api/messages");
	void kite.authFetch("/api/messages/counts");
	await turn();
	void kite.authFetch("/api/folders");
	await turn();
	assert.deepEqual(went, ["assign /login"]);
	assert.equal(sessionStorage.getItem("kite-reload-flight"), null);
	assert.equal(localStorage.getItem(KEY), null);
	assert.equal(kite.tabAccount(), null);
});

test("a late refusal in a tab that knows no account leaves the key another tab wrote meanwhile", async () => {
	kite.settleTabAccount(null);
	const answer = globalThis.fetch;
	let refuse;
	globalThis.fetch = () => new Promise((resolve) => (refuse = resolve));
	void kite.authFetch("/api/messages");
	// Another tab signs in while that request is out.
	localStorage.setItem(KEY, "b");
	refuse(Response.json({ error: "Unauthorized" }, { status: 401 }));
	await turn();
	globalThis.fetch = answer;
	assert.equal(localStorage.getItem(KEY), "b");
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
	await otherTabSignsOutOffline();
	await kite.checkSessionUser();
	assert.deepEqual(kite.tabAccountView(), { state: "held", signedOut: true, heldSend: false });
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
	// The open message was the first user's: the page mounts again on the list, still without a load.
	assert.deepEqual(addresses, ["/inbox"]);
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
	for (const [status, has, outcome] of [
		[409, "trash", { error: "No", gone: true }],
		[404, "trash", { error: "No", gone: true }],
		[503, "trash", { error: "No", gone: false }],
		// What became of it is not known, so the bar goes on asking.
		[404, null, { error: "Could not undo send", gone: false }],
	]) {
		globalThis.fetch = async (input) =>
			input === "/api/send/undo"
				? Response.json({ error: "No" }, { status })
				: Response.json({ status: has }, { status: has ? 200 : 500 });
		assert.deepEqual(await kite.requestUndoSend(heldFor(5_000)), outcome);
	}
	globalThis.fetch = answer;
});

/** The server answers an Undo with `undo` and has the message as `status`; both may throw for a lost connection. */
async function withMail(undo, status, run) {
	const answer = globalThis.fetch;
	const asked = [];
	globalThis.fetch = async (input, init) => {
		asked.push(String(input));
		if (input === "/api/send/undo") return undo(init);
		if (input === "/api/messages/msg_1/status") return status();
		return answer(input, init);
	};
	try {
		await run(asked);
	} finally {
		globalThis.fetch = answer;
	}
}
const lost = () => Promise.reject(new TypeError("Failed to fetch"));
const has = (status) => () => Response.json({ status });

test("an Undo whose answer was lost asks what became of the message", async () => {
	const notUndone = { error: "Could not undo send", gone: false };
	const refused = () => Response.json({ error: "Message not found" }, { status: 404 });
	const tooLate = () => Response.json({ error: "Already sent" }, { status: 409 });
	for (const [undo, status, outcome] of [
		[lost, has("draft"), { draftId: "msg_1" }],
		[lost, has("queued"), notUndone],
		[lost, lost, notUndone],
		// Pressed again after an answer that was lost: the first one took it back.
		[refused, has("draft"), { draftId: "msg_1" }],
		// On its way out, which can still fail.
		[tooLate, has("queued"), notUndone],
		[tooLate, has("sent"), { sent: true }],
		[refused, has("sent"), { sent: true }],
		[lost, has("sent"), { sent: true }],
	])
		await withMail(undo, status, async () => {
			const answer = kite.requestUndoSend(heldFor(5_000));
			assert.deepEqual(await answer, outcome);
		});
});

test("an Undo without an answer gives up after a while, and then finds out what is true", async (t) => {
	const limits = [];
	const stops = [];
	t.mock.method(AbortSignal, "timeout", (ms) => {
		const stop = new AbortController();
		limits.push(ms);
		stops.push(() => stop.abort(new DOMException("Too late", "TimeoutError")));
		return stop.signal;
	});
	const never = (init) =>
		new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal.reason)));
	for (const [status, outcome] of [
		["draft", { draftId: "msg_1" }],
		["sent", { sent: true }],
		["queued", { error: "Could not undo send", gone: false }],
	])
		await withMail(never, has(status), async (asked) => {
			const answer = kite.requestUndoSend(heldFor(5_000));
			await new Promise((resolve) => setImmediate(resolve));
			// The first limit is how long the message is held; the second is the request's own.
			assert.equal(limits.at(-1), 10_000);
			stops.at(-1)();
			assert.deepEqual(await Promise.race([answer, new Promise((resolve) => setTimeout(resolve, 500))]), outcome);
			// Asked to take it back once: only the person asks again.
			assert.deepEqual(asked, ["/api/send/undo", "/api/messages/msg_1/status"]);
		});
});

test("what became of a message is only said once the server has it as sent, taken back or failed", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { signal } = new AbortController();
	const follow = async (answers) => {
		let result = "waits";
		const waiting = [...answers];
		let asked = 0;
		await withMail(
			lost,
			() => {
				asked += 1;
				return (waiting.length > 1 ? waiting.shift() : waiting[0])();
			},
			async () => {
				void kite.settledSendStatus("msg_1", signal).then((status) => (result = status));
				for (let round = 0; round < 12 && result === "waits"; round++) {
					t.mock.timers.tick(10_000);
					await new Promise((resolve) => setImmediate(resolve));
				}
			},
		);
		return [result, asked];
	};
	assert.deepEqual(await follow([has("queued"), lost, has("sent")]), ["sent", 3]);
	assert.deepEqual(await follow([has("draft")]), ["draft", 1]);
	// Still not known after a while: nothing is claimed, and nothing more is asked.
	const refused = () => Response.json({ error: "Broken" }, { status: 500 });
	assert.deepEqual(await follow([has("queued")]), [null, 8]);
	assert.deepEqual(await follow([lost]), [null, 8]);
	assert.deepEqual(await follow([refused]), [null, 8]);
	// Offline is another matter: asked on until the connection is back.
	const online = Object.getOwnPropertyDescriptor(navigator, "onLine");
	Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
	try {
		assert.deepEqual(await follow([lost]), ["waits", 12]);
	} finally {
		if (online) Object.defineProperty(navigator, "onLine", online);
		else delete navigator.onLine;
	}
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

test("a stray 401 while the session is this tab's own does not end it, and a read is asked for once more", async () => {
	server.strays = 1;
	assert.equal((await (await kite.authFetch("/api/messages")).json()).of, "a");
	server.strays = 1;
	const save = { method: "PATCH", body: "{}", waitForAccount: true };
	assert.equal((await (await kite.authFetch("/api/drafts/d1", save)).json()).of, "a");
	// Any other write is answered as it was refused, and nothing is sent twice.
	server.strays = 1;
	server.requests.length = 0;
	assert.equal((await kite.authFetch("/api/send", { method: "POST", body: "{}" })).status, 401);
	assert.equal(server.requests.filter(({ url }) => url === "/api/send").length, 1);
	// A route that always refuses is not asked forever.
	server.strays = 10;
	assert.equal((await kite.authFetch("/api/messages")).status, 401);
	assert.equal(server.strays, 8);
	page.composer = true;
	assert.equal((await kite.authFetch("/api/messages")).status, 401);
	assert.equal(localStorage.getItem(KEY), "a");
	assert.equal(kite.tabAccountState(), "same");
	assert.deepEqual(went, []);
});

test("a covered tab comes back when the server names its user, and puts a lost session key back", async () => {
	page.composer = true;
	otherTabSets(null);
	assert.deepEqual(kite.tabAccountView(), { state: "held", signedOut: true, heldSend: false });
	await kite.checkSessionUser();
	assert.equal(kite.tabAccountState(), "same");
	assert.equal(localStorage.getItem(KEY), "a");

	// Signed out for real: the server knows nobody, or somebody else.
	otherTabSets(null);
	server.cookie = null;
	await kite.checkSessionUser();
	assert.equal(kite.tabAccountState(), "held");
	assert.equal(localStorage.getItem(KEY), null);
	server.cookie = "b";
	await kite.checkSessionUser();
	assert.equal(kite.tabAccountState(), "held");
});

test("signing in again forgets an earlier sign-out", async () => {
	await otherTabSignsOutOffline();
	kite.setClientSessionKey("a");
	page.composer = true;
	otherTabSets(null);
	await kite.checkSessionUser();
	assert.equal(kite.tabAccountState(), "same");
});

test("a page the person chose not to leave offers its way out again, and goes only when asked to", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
	// beforeEach settled the tab with the real clock; "Leave site?" answered with no is a reload that does nothing.
	const askToLeave = () => window.dispatchEvent({ type: "beforeunload", defaultPrevented: true });
	otherTabSets("b");
	askToLeave();
	assert.equal(kite.tabAccountState(), "leaving");
	t.mock.timers.tick(4_000);
	assert.equal(kite.tabAccountState(), "leaving");
	t.mock.timers.tick(2_000);
	assert.equal(kite.tabAccountState(), "held");
	// It does not ask again by itself.
	t.mock.timers.tick(20_000);
	assert.deepEqual(went, ["/inbox"]);
	kite.loadSignedInAccount();
	assert.deepEqual(went, ["/inbox", "/inbox"]);
	askToLeave();
	assert.equal(kite.tabAccountState(), "leaving");
	t.mock.timers.tick(6_000);
	assert.equal(kite.tabAccountState(), "held");

	// Back again, and the next switch is followed as ever.
	otherTabSets("a");
	assert.equal(kite.tabAccountState(), "same");
	otherTabSets("b");
	assert.equal(went.length, 3);
	otherTabSets("a");
});

test("a reload that is only slow offers a way out and claims nothing unfinished", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
	otherTabSets("b");
	window.dispatchEvent({ type: "beforeunload", defaultPrevented: false });
	t.mock.timers.tick(6_000);
	assert.equal(kite.tabAccountState(), "slow");
	// The page is still on its way: nothing loads it a second time.
	t.mock.timers.tick(20_000);
	kite.checkTabAccount();
	assert.deepEqual(went, ["/inbox"]);
	otherTabSets("a");
	assert.equal(kite.tabAccountState(), "same");
});

test("a database update that runs keeps the tab, which goes once it is done", async () => {
	const answer = globalThis.fetch;
	const channel = globalThis.BroadcastChannel;
	// An open channel would keep the test process running.
	globalThis.BroadcastChannel = undefined;
	let finish;
	globalThis.fetch = (input, init = {}) =>
		input !== "/api/admin/migrations"
			? answer(input, init)
			: init.method === "POST"
				? new Promise(
						(resolve) => (finish = () => resolve(Response.json({ ready: true, pending: [], applied: ["x"] }))),
					)
				: Promise.resolve(Response.json({ pending: ["x"] }));
	try {
		const run = kite.applyMigrations(["x"], "admin");
		await turn();
		otherTabSets("b");
		assert.equal(kite.tabAccountState(), "held");
		assert.deepEqual(went, []);
		finish();
		assert.equal((await run).ok, true);
		kite.checkTabAccount();
		assert.deepEqual(went, ["/inbox"]);
	} finally {
		globalThis.fetch = answer;
		globalThis.BroadcastChannel = channel;
	}
});
