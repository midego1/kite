import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test, { beforeEach } from "node:test";
import { bundleModules, root } from "./support/modules-bundle.mjs";

// This tab takes another account itself (the account menu, or signing out with a second account): the page starts over,
// and nothing asked for the account it left comes back to it.

const KEY = "kite-session-user";
const storage = () => {
	const items = new Map();
	return {
		items,
		getItem: (key) => items.get(key) ?? null,
		setItem: (key, value) => items.set(key, String(value)),
		removeItem: (key) => items.delete(key),
	};
};
const listeners = new Map();
const changes = [];
const addresses = [];
globalThis.HTMLElement ??= class {};
globalThis.localStorage = storage();
globalThis.sessionStorage = storage();
globalThis.document = {
	querySelector: () => null,
	addEventListener: () => {},
	activeElement: null,
	body: { inert: false },
	documentElement: { classList: { remove() {} } },
};
globalThis.window = {
	history: { replaceState: (_state, _title, url) => addresses.push(url) },
	location: { pathname: "/inbox/msg_1", search: "", reload() {}, replace() {}, assign() {} },
	addEventListener: (type, listener) => listeners.set(type, [...(listeners.get(type) ?? []), listener]),
	removeEventListener: () => {},
	dispatchEvent: (event) => {
		if (event.type === "kite:auth-session-changed") changes.push(event.detail);
		for (const listener of listeners.get(event.type) ?? []) listener(event);
		return true;
	},
	setTimeout,
	clearTimeout,
	localStorage: globalThis.localStorage,
};

const kite = await bundleModules("kite-switch-here-", [
	["authFetch, setClientSessionKey", "src/lib/auth/client.ts"],
	["switchBrowserAccount, UNANSWERED, UNSAVED_WORK", "src/lib/auth/accounts-client.ts"],
	["logoutClientSession", "src/lib/auth/logout.ts"],
	["isLeftAddress, saveBeforeSwitch, hasLeftAccount, settleTabAccount, tabAccount", "src/lib/auth/tab-account.ts"],
	["lookAfterMessage", "src/components/compose/outgoing-message.ts"],
	["createDraftSaveQueue", "src/components/compose/draft-autosave-utils.ts"],
	["settleStepUp, subscribeToStepUp", "src/lib/auth/step-up-client.ts"],
	["fetchReaderThread", "src/components/messages/reader-thread.ts"],
	["loadShowFullRecipientAddresses", "src/components/messages/use-show-full-recipient-addresses-utils.ts"],
	["fetchMailboxOptions", "src/components/mailbox-provider-utils.ts"],
	["fetchMessageCounts, fetchMessageList, getCachedMessageList", "src/hooks/utils.ts"],
	["isMarkedFailure, isPassingFailure, loadWithRetries", "src/hooks/retry-utils.ts"],
]);

/** Requests as they left, each answered by the test. */
let sent = [];
globalThis.fetch = (input, init = {}) =>
	new Promise((resolve, reject) => {
		const expected = new Headers(init.headers).get("X-Kite-Expected-User");
		sent.push({ url: String(input), method: init.method ?? "GET", expected, answer: resolve, fail: reject });
		init.signal?.addEventListener("abort", () => reject(init.signal.reason));
	});
const turn = () => new Promise((resolve) => setTimeout(resolve, 10));
/** What became of a promise after a while: "never" is what a left account's requests get. */
async function outcome(promise) {
	return Promise.race([
		promise.then(
			(value) => ({ value }),
			(error) => ({ error }),
		),
		new Promise((resolve) => setTimeout(resolve, 50, "never")),
	]);
}

beforeEach(() => {
	sent = [];
	window.location.pathname = "/inbox/msg_1";
	localStorage.items.clear();
	localStorage.setItem(KEY, "a");
	kite.settleTabAccount("a");
	changes.length = 0;
	addresses.length = 0;
});

test("a switch in a page of the app draws it anew, at an address without the old account's message", () => {
	kite.setClientSessionKey("b");
	assert.deepEqual(changes, [{ authenticated: true, startOver: true }]);
	assert.deepEqual(addresses, ["/inbox"]);
	assert.equal(kite.tabAccount(), "b");
	assert.equal(kite.hasLeftAccount("a"), true);
	assert.equal(kite.hasLeftAccount("b"), false);
	assert.equal(kite.hasLeftAccount(null), false);
});

test("signing in on a page without an account's mail draws nothing anew", () => {
	window.location.pathname = "/login";
	kite.setClientSessionKey("b");
	assert.deepEqual(changes, [{ authenticated: true, startOver: false }]);
	assert.deepEqual(addresses, []);
});

test("signing out with a second account signed in starts over as that account", async () => {
	const done = kite.logoutClientSession();
	await turn();
	sent[0].answer(Response.json({ userId: "b" }));
	assert.equal(await done, "switched");
	assert.deepEqual(changes.at(-1), { authenticated: true, startOver: true });
	assert.equal(kite.tabAccount(), "b");
});

test("no answer for the account the tab left reaches anyone: read or write, done, refused or failed", async () => {
	const asked = [
		kite.authFetch("/api/messages"),
		kite.authFetch("/api/messages/bulk", { method: "POST", body: "{}" }),
		kite.authFetch("/api/drafts", { method: "POST", body: "{}", waitForAccount: true }),
		kite.authFetch("/api/folders"),
		kite.authFetch("/api/send", { method: "POST", body: "{}" }),
		kite.authFetch("/api/messages/counts"),
	];
	assert.deepEqual(
		sent.map(({ expected }) => expected),
		Array(6).fill("a"),
	);
	kite.setClientSessionKey("b");
	sent[0].answer(Response.json({ messages: [{ subject: "a's" }] }));
	sent[1].answer(Response.json({ ok: true }));
	sent[2].answer(Response.json({ error: "Unauthorized" }, { status: 401 }));
	sent[3].fail(new TypeError("Failed to fetch"));
	sent[4].fail(new TypeError("Failed to fetch"));
	sent[5].answer(Response.json({}, { status: 503 }));
	assert.deepEqual(await Promise.all(asked.map(outcome)), Array(6).fill("never"));
	assert.equal(sent.length, 6, "and nothing of it is asked for again as the new account");
});

test("a request the page gave up itself still ends, and the switch's own answer always arrives", async () => {
	const controller = new AbortController();
	const read = kite.authFetch("/api/messages", { signal: controller.signal });
	const own = kite.authFetch("/api/auth/me", { anyAccount: true });
	kite.setClientSessionKey("b");
	controller.abort();
	assert.equal((await outcome(read)).error?.name, "AbortError");
	sent[1].answer(Response.json({ user: { id: "b" } }));
	assert.equal((await outcome(own)).value.status, 200);
});

test("what one account waits for is not handed to it later: back again, it asks anew", async () => {
	void kite.fetchReaderThread("msg_1");
	void kite.loadShowFullRecipientAddresses();
	kite.setClientSessionKey("b");
	for (const request of sent) request.answer(Response.json({}));
	await turn();
	kite.setClientSessionKey("a");
	sent = [];
	const thread = kite.fetchReaderThread("msg_1");
	const setting = kite.loadShowFullRecipientAddresses();
	assert.equal(sent.length, 2);
	sent[0].answer(Response.json({ messages: [] }));
	sent[1].answer(Response.json({ enabled: true }));
	assert.equal((await outcome(thread)).value.ok, true);
	assert.equal((await outcome(setting)).value, true);
});

test("a question whether it is really you, asked for the old account, sends nothing as the new one", async () => {
	let question = null;
	const stop = kite.subscribeToStepUp((pending) => (question = pending));
	const change = kite.authFetch("/api/keys", { method: "POST", body: "{}" });
	sent[0].answer(
		Response.json(
			{ error: "Confirm", code: "STEP_UP_REQUIRED", stepUp: { methods: ["password"], secondFactor: false } },
			{ status: 403 },
		),
	);
	await turn();
	assert.ok(question);
	kite.setClientSessionKey("b");
	kite.settleStepUp(question.id, true);
	assert.equal(await outcome(change), "never");
	assert.equal(sent.length, 1);
	stop();
});

test("what was typed last is saved as its own account before the session changes hands", async () => {
	const save = async () => (await kite.authFetch("/api/drafts", { method: "POST", body: "{}" })).ok;
	const forget = kite.saveBeforeSwitch(save);
	const switching = kite.switchBrowserAccount("b");
	await turn();
	assert.equal(document.body.inert, true, "nothing can be typed after the last save");
	assert.deepEqual(
		sent.map(({ url, expected }) => [url, expected]),
		[["/api/drafts", "a"]],
	);
	sent[0].answer(Response.json({ draft: { id: "d" } }));
	await turn();
	assert.equal(sent[1].url, "/api/auth/switch");
	sent[1].answer(Response.json({ userId: "b" }));
	assert.equal(await switching, null);
	assert.equal(document.body.inert, false);
	forget();

	// Going back from the cover: the session is already the other account's, so nothing is saved as theirs.
	sent = [];
	const forgetAgain = kite.saveBeforeSwitch(save);
	localStorage.setItem(KEY, "a");
	void kite.switchBrowserAccount("b");
	await turn();
	assert.deepEqual(
		sent.map(({ url }) => url),
		["/api/auth/switch"],
	);
	forgetAgain();
	localStorage.setItem(KEY, "b");
});

test("a message that cannot be saved stops the switch, and never a sign-out", async (t) => {
	const refused = kite.saveBeforeSwitch(async () => false);
	assert.equal(await kite.switchBrowserAccount("b"), kite.UNSAVED_WORK);
	refused();
	const broken = kite.saveBeforeSwitch(() => Promise.reject(new Error("offline")));
	assert.equal(await kite.switchBrowserAccount("b"), kite.UNSAVED_WORK);
	broken();
	assert.equal(sent.length, 0);
	assert.equal(kite.tabAccount(), "a");
	assert.equal(document.body.inert, false);

	t.mock.timers.enable({ apis: ["setTimeout"] });
	const forget = kite.saveBeforeSwitch(() => new Promise(() => {}));
	const switching = kite.switchBrowserAccount("b");
	await Promise.resolve();
	t.mock.timers.tick(3_000);
	assert.equal(await switching, kite.UNSAVED_WORK);
	assert.equal(sent.length, 0);

	void kite.logoutClientSession();
	await Promise.resolve();
	t.mock.timers.tick(3_000);
	for (let i = 0; i < 10; i += 1) await Promise.resolve();
	assert.equal(sent[0]?.url, "/api/auth/logout");
	assert.equal(sent[0].expected, "a");
	forget();
});

test("a sign-out that waited while the tab took another account does not sign that one out", async () => {
	let saved = () => {};
	const forget = kite.saveBeforeSwitch(() => new Promise((resolve) => (saved = () => resolve(true))));
	const leaving = kite.logoutClientSession();
	await turn();
	kite.setClientSessionKey("b");
	saved();
	assert.equal(await leaving, "switched");
	assert.equal(kite.tabAccount(), "b");
	assert.equal(sent.filter(({ url }) => url === "/api/auth/logout").length, 0);
	forget();
});

/** Requests with a time limit are given up when the test says so. */
function controlTimeLimits(t) {
	const limits = [];
	t.mock.method(AbortSignal, "timeout", (ms) => {
		const controller = new AbortController();
		limits.push({ ms, pass: () => controller.abort(new DOMException("Timed out", "TimeoutError")) });
		return controller.signal;
	});
	return limits;
}

for (const { name, cookie, result, account } of [
	{ name: "never arrived", cookie: "a", result: "UNANSWERED", account: "a" },
	{ name: "did arrive", cookie: "b", result: null, account: "b" },
	{ name: "nothing is known of", cookie: null, result: "UNANSWERED", account: "a" },
]) {
	test(`a switch without an answer gives the page back, as whoever is signed in: one that ${name}`, async (t) => {
		const limits = controlTimeLimits(t);
		const forget = kite.saveBeforeSwitch(async () => true);
		const switching = kite.switchBrowserAccount("b");
		await turn();
		assert.equal(document.body.inert, true);
		assert.ok(limits[0].ms <= 10_000);
		limits[0].pass();
		await turn();
		assert.equal(sent[1].url, "/api/auth/me");
		if (cookie) sent[1].answer(Response.json({ user: { id: cookie } }));
		else limits[1].pass();
		assert.equal(await switching, result);
		assert.equal(document.body.inert, false);
		assert.equal(kite.tabAccount(), account);
		assert.equal(localStorage.getItem(KEY), account);
		forget();
	});
}

test("an answer that stops halfway is no answer either", async (t) => {
	const limits = controlTimeLimits(t);
	const switching = kite.switchBrowserAccount("b");
	await turn();
	let body;
	sent[0].answer(new Response(new ReadableStream({ start: (controller) => (body = controller) })));
	await turn();
	limits[0].pass();
	body.error(new Error("aborted"));
	await turn();
	sent[1].answer(Response.json({ user: { id: "b" } }));
	assert.equal(await switching, null);
	assert.equal(kite.tabAccount(), "b");
});

for (const { name, answer, result, account } of [
	{ name: "still signed in", answer: { user: { id: "a" } }, result: "signed-in", account: "a" },
	{ name: "the next account's", answer: { user: { id: "b" } }, result: "switched", account: "b" },
	{ name: "nobody's any more", answer: 401, result: "signed-out", account: null },
	{ name: "unknown", answer: null, result: "unconfirmed", account: null },
]) {
	test(`a sign-out without an answer asks whose the session is: ${name}`, async (t) => {
		const limits = controlTimeLimits(t);
		const forget = kite.saveBeforeSwitch(async () => true);
		const leaving = kite.logoutClientSession();
		await turn();
		assert.equal(sent[0].url, "/api/auth/logout");
		limits[0].pass();
		await turn();
		if (answer === null) limits[1].pass();
		else sent[1].answer(answer === 401 ? Response.json({}, { status: 401 }) : Response.json(answer));
		assert.equal(await leaving, result);
		assert.equal(document.body.inert, false);
		assert.equal(kite.tabAccount(), account);
		forget();
	});
}

test("the notice over the page keeps its buttons while it goes back", async () => {
	const forget = kite.saveBeforeSwitch(async () => true);
	localStorage.setItem(KEY, "b");
	void kite.switchBrowserAccount("a");
	await turn();
	assert.equal(sent[0].url, "/api/auth/switch");
	assert.equal(document.body.inert, false);
	localStorage.setItem(KEY, "a");
	forget();
});

/** A message sent from the composer, whose draft (or none) is older than its last words. */
function outgoing(draftId) {
	const saved = [];
	const discarded = [];
	// As the composer's own save: whether the draft holds the words, not whether there is a draft.
	let stored = false;
	const queue = kite.createDraftSaveQueue({
		save: (snapshot, id) =>
			new Promise((resolve) => {
				const answer = (savedId) => {
					stored = savedId !== null;
					resolve(savedId);
				};
				saved.push({ snapshot, id, answer });
			}),
		discard: (id) => discarded.push(id),
	});
	const message = kite.lookAfterMessage(queue, (snapshot) => queue.enqueue(snapshot).then(() => stored), "all words");
	message.leaves(draftId);
	return { saved, discarded, queue, message };
}

test("a switch waits for a message on its way: taken, it goes on", async () => {
	const { saved, message } = outgoing("d1");
	const switching = kite.switchBrowserAccount("b");
	await turn();
	assert.equal(sent.length, 0);
	assert.equal(message.accepted(), "d1");
	await turn();
	assert.equal(sent[0].url, "/api/auth/switch");
	assert.equal(saved.length, 0);
	sent[0].answer(Response.json({ userId: "b" }));
	assert.equal(await switching, null);
});

test("a message refused during a switch is a draft again, and the account stays", async () => {
	const { saved, queue, message } = outgoing("d1");
	const switching = kite.switchBrowserAccount("b");
	await turn();
	assert.deepEqual(message.refused(), { draftId: "d1", kept: false });
	queue.reset("d1");
	await turn();
	assert.deepEqual([saved[0].snapshot, saved[0].id], ["all words", "d1"]);
	saved[0].answer("d1");
	assert.equal(await switching, kite.UNSAVED_WORK);
	assert.equal(sent.length, 0);
});

/** Lets what is on its way finish while the timers are mocked. */
async function settle() {
	for (let i = 0; i < 40; i += 1) await Promise.resolve();
}

test("a message without an answer is kept as a draft, and the switch goes on once that is stored", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { saved, message } = outgoing("d1");
	const switching = kite.switchBrowserAccount("b");
	await settle();
	t.mock.timers.tick(1_000);
	await settle();
	assert.deepEqual([saved[0].snapshot, saved[0].id], ["all words", "d1"]);
	assert.equal(sent.length, 0, "not before the draft is stored");
	saved[0].answer("d1");
	await settle();
	assert.equal(sent[0].url, "/api/auth/switch");
	sent[0].answer(Response.json({ userId: "b" }));
	assert.equal(await switching, null);
	message.forget();
});

test("a message without an answer whose draft could not be stored keeps the account", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { saved, queue, message } = outgoing("d1");
	const switching = kite.switchBrowserAccount("b");
	await settle();
	t.mock.timers.tick(1_000);
	await settle();
	saved[0].answer(null);
	assert.equal(await switching, kite.UNSAVED_WORK);
	assert.equal(queue.draftId, "d1", "a failed save keeps the id, which proves nothing");
	assert.equal(sent.length, 0);
	message.forget();
});

test("a message taken while its draft is being stored does not hold up the switch", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { saved, message } = outgoing("d1");
	const switching = kite.switchBrowserAccount("b");
	await settle();
	t.mock.timers.tick(1_000);
	await settle();
	message.accepted();
	saved[0].answer(null);
	await settle();
	assert.equal(sent[0].url, "/api/auth/switch");
	sent[0].answer(Response.json({ userId: "b" }));
	assert.equal(await switching, null);
});

test("the draft kept for a message is made once, and goes when the message was sent after all", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (const accepted of [true, false]) {
		sent = [];
		const { saved, discarded, queue, message } = outgoing(null);
		const leaving = kite.switchBrowserAccount("b");
		await settle();
		t.mock.timers.tick(1_000);
		await settle();
		assert.deepEqual([saved[0].snapshot, saved[0].id], ["all words", null]);
		saved[0].answer("d2");
		await settle();
		// The server refuses the switch, so the account is still the old one when the message is answered.
		sent[0].answer(Response.json({ error: "No" }, { status: 403 }));
		assert.notEqual(await leaving, null);
		if (accepted) {
			assert.equal(message.accepted(), "d2", "the draft to delete");
			assert.equal(queue.draftId, null);
		} else assert.deepEqual(message.refused(), { draftId: "d2", kept: true });
		assert.deepEqual(discarded, []);
	}

	// The answer comes while that draft is still being made: the queue removes it.
	const { saved, discarded, message } = outgoing(null);
	void kite.logoutClientSession();
	await settle();
	t.mock.timers.tick(1_000);
	await settle();
	assert.equal(message.accepted(), null);
	saved[0].answer("d3");
	await settle();
	assert.deepEqual(discarded, ["d3"]);
});

test("a passing failure is no list: it is asked for again, and never kept", async () => {
	for (const status of [408, 429, 500, 503]) assert.equal(kite.isPassingFailure(status), true);
	for (const status of [200, 401, 404, 409]) assert.equal(kite.isPassingFailure(status), false);
	const params = new URLSearchParams({ status: "received" });
	const list = kite.loadWithRetries(
		() => kite.fetchMessageList(params),
		() => true,
		[1, 1],
	);
	sent[0].answer(Response.json({ error: "Not now" }, { status: 503 }));
	await turn();
	assert.equal(kite.getCachedMessageList(params), undefined);
	sent[1].fail(new TypeError("Failed to fetch"));
	await turn();
	sent[2].answer(Response.json({ messages: [{ id: "m" }] }));
	assert.deepEqual(await list, { messages: [{ id: "m" }] });

	sent = [];
	const mailboxes = kite.fetchMailboxOptions();
	sent[0].answer(Response.json({}, { status: 500 }));
	assert.equal(kite.isMarkedFailure(await mailboxes), true);
	void kite.fetchMailboxOptions();
	assert.equal(sent.length, 2, "not kept as no mailboxes");

	const counts = kite.fetchMessageCounts("mb");
	sent[2].answer(Response.json({}, { status: 503 }));
	await assert.rejects(counts);
});

test("retries end with the last outcome, or as soon as nobody wants the answer", async () => {
	let attempts = 0;
	const failing = async () => {
		attempts += 1;
		throw new Error(`failed ${attempts}`);
	};
	await assert.rejects(
		kite.loadWithRetries(failing, () => true, [1, 1]),
		/failed 3/,
	);
	attempts = 0;
	await assert.rejects(
		kite.loadWithRetries(failing, () => false, [1, 1]),
		/failed 1/,
	);
});

/** Requests sent without authFetch that are about nobody's mail, or about whoever the cookie names. */
const WITHOUT_ACCOUNT = [
	"src/app/(auth)/",
	"src/app/book/",
	"src/app/d/",
	"src/components/admin-backup-health-query.ts",
	"src/components/admin-database-size-query.ts",
	"src/components/admin-update-card-utils.ts",
	"src/components/branding-provider-utils.ts",
	"src/components/changelog-dialog.tsx",
	"src/components/migration-apply.ts",
	"src/components/settings/import-size-utils.ts",
	"src/components/update-available-host.tsx",
	"src/components/use-migrations-notice.ts",
];

test("every request of the browser says for which account it is meant", () => {
	const offenders = [];
	for (const directory of ["src/app", "src/components", "src/hooks"]) {
		for (const file of readdirSync(join(root, directory), { recursive: true })) {
			const path = `${directory}/${file}`;
			if (!/\.tsx?$/.test(path) || path.startsWith("src/app/api/")) continue;
			if (WITHOUT_ACCOUNT.some((known) => path.startsWith(known))) continue;
			const source = readFileSync(join(root, path), "utf8");
			for (const { index } of source.matchAll(/(?<![\w.])fetch\(|new XMLHttpRequest/g))
				if (!source.slice(index, index + 700).includes("getAuthHeaders(")) offenders.push(`${path}:${index}`);
		}
	}
	assert.deepEqual(offenders, []);
});

test("the open message's address stays given up while the router still names it, until it is opened again", () => {
	const { location, history } = globalThis.window;
	const replaceState = history.replaceState;
	history.replaceState = (_state, _title, url) => void (location.pathname = url);
	try {
		location.pathname = "/inbox/msg_left";
		kite.settleTabAccount("user_a");
		assert.equal(kite.isLeftAddress("/inbox/msg_left"), false);
		kite.setClientSessionKey("user_b");
		assert.equal(location.pathname, "/inbox");
		assert.equal(kite.isLeftAddress("/inbox/msg_left"), true);
		assert.equal(kite.isLeftAddress("/inbox"), false);
		location.pathname = "/inbox/msg_left";
		assert.equal(kite.isLeftAddress("/inbox/msg_left"), false);
	} finally {
		history.replaceState = replaceState;
		location.pathname = "/inbox/msg_1";
	}
});
