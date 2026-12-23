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
	dispatchEvent: () => true,
	setTimeout,
	clearTimeout,
};

const kite = await bundleModules("kite-tab-account-", [
	["authFetch, clearClientSessionKey, confirmSessionUser, setClientSessionKey", "src/lib/auth/client.ts"],
	["fetchAuthMe", "src/lib/auth/me-client.ts"],
	[
		"beginUnfinishedWork, checkTabAccount, hasAccountMoved, settleTabAccount, tabAccount, tabAccountState, trackWrite",
		"src/lib/auth/tab-account.ts",
	],
	["landingPathForOtherAccount, recentReloads", "src/lib/auth/tab-account-utils.ts"],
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
	assert.equal((await kite.authFetch("/api/messages")).status, 401);
	assert.deepEqual(went, []);
	assert.equal(kite.tabAccountState(), "held");

	page.composer = false;
	localStorage.setItem(KEY, "a");
	kite.settleTabAccount("a");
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
