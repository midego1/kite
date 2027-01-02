import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { JSDOM } from "jsdom";
import { bundleModules, root } from "./support/modules-bundle.mjs";

// The browser half reads the page it loaded on when the module is first evaluated.
const timers = [];
const stored = new Map();
const listeners = [];
globalThis.window = {
	location: { pathname: "/inbox/msg_open" },
	setTimeout: (run) => timers.push(run),
	clearTimeout: () => {},
	// The list hooks and the start-up request listen for app events when their modules load.
	addEventListener: (type, listener) => listeners.push([type, listener]),
	removeEventListener: () => {},
};
/** What the app does after any change to mail: every listener of the event runs. */
function announceMailChanged() {
	for (const [type, listener] of listeners) if (type === "kite:messages-changed") listener(new Event(type));
}
globalThis.localStorage = {
	getItem: (key) => stored.get(key) ?? null,
	setItem: (key, value) => stored.set(key, value),
	removeItem: (key) => stored.delete(key),
};

const {
	START_AUTO_MAILBOX,
	START_GLOBAL,
	START_HAND_OUT_MS,
	START_MAX_AGE_MS,
	START_MAX_PAGES,
	START_MAX_PARTS,
	START_PLAN_STORAGE_KEY,
	SESSION_USER_STORAGE_KEY,
	autoMailboxId,
	defaultStartPlan,
	isRememberedStartUrl,
	isStartPartUrl,
	parseStartParts,
	startAnswerUser,
	startPlanPage,
	startRequestScript,
	wantsAutoMailbox,
	withMailboxId,
	withinBudget,
	writeStartPlan,
	clearStartPlan,
	forgetStartRequest,
	noteStartUrl,
	startAnswersTaken,
	takeStartPart,
	getMessageQueryParams,
	d1SessionMode,
} = await bundleModules("kite-start-request-", [
	[
		"START_AUTO_MAILBOX, START_GLOBAL, START_HAND_OUT_MS, START_MAX_AGE_MS, START_MAX_PAGES, START_MAX_PARTS, START_PLAN_STORAGE_KEY, SESSION_USER_STORAGE_KEY, autoMailboxId, defaultStartPlan, isRememberedStartUrl, isStartPartUrl, parseStartParts, startAnswerUser, startPlanPage, startRequestScript, wantsAutoMailbox, withMailboxId, withinBudget, writeStartPlan",
		"src/lib/start/start-request-utils.ts",
	],
	[
		"clearStartPlan, forgetStartRequest, noteStartUrl, startAnswersTaken, takeStartPart",
		"src/lib/start/start-request.ts",
	],
	["getMessageQueryParams", "src/hooks/utils.ts"],
	["d1SessionMode", "src/lib/d1-session-utils.ts"],
]);

const INBOX = "/api/messages?timeZone=UTC&direction=inbound&status=received&mailboxId=mbx_1&limit=25&group=thread";
const COUNTS = "/api/messages/counts?mailboxId=mbx_1";

test("only a message list or the counts can be a part", () => {
	for (const url of [INBOX, COUNTS, "/api/messages/counts", "/api/messages/counts?breakdown=inbox"]) {
		assert.equal(isStartPartUrl(url), true, url);
	}
	for (const url of [
		"/api/messages",
		"/api/messages/msg_1",
		"/api/messages/msg_1/thread?detail=1",
		"/api/messages/bulk",
		"/api/messages/navigation?id=msg_1",
		"/api/auth/me",
		"/api/mailboxes",
		"/api/accounts",
		"/api/admin/backups",
		"//evil.example/api/messages?status=received",
		"https://evil.example/api/messages?status=received",
		"api/messages?status=received",
		"/api/messages?status=received#x",
		`/api/messages?q=${"x".repeat(700)}`,
	]) {
		assert.equal(isStartPartUrl(url), false, url);
	}
});

test("a search, a later page and a list by meaning are never remembered", () => {
	assert.equal(isRememberedStartUrl(INBOX), true);
	assert.equal(isRememberedStartUrl(COUNTS), true);
	for (const extra of ["q=invoice", "title=invoice", "cursor=abc", "offset=25", "semantic=0"]) {
		assert.equal(isRememberedStartUrl(`${INBOX}&${extra}`), false, extra);
	}
	assert.equal(isRememberedStartUrl("/api/auth/me"), false);
});

test("a plan belongs to the folder, not to the message open in it", () => {
	assert.equal(startPlanPage("/inbox"), "/inbox");
	assert.equal(startPlanPage("/inbox/msg_1"), "/inbox");
	assert.equal(startPlanPage("/folders/fld_1"), "/folders/fld_1");
	assert.equal(startPlanPage("/folders/fld_1/msg_1"), "/folders/fld_1");
	assert.equal(startPlanPage("/"), "/");
});

test("a browser that remembers nothing asks for what the Inbox itself asks for", () => {
	const [list, counts] = defaultStartPlan("/inbox", "Europe/Amsterdam");
	// The list hook's own address for the Inbox's first page in conversation view (its defaults).
	const params = getMessageQueryParams("inbox", START_AUTO_MAILBOX, { limit: 25, group: "thread", read: "all" });
	params.set("timeZone", "Europe/Amsterdam");
	assert.equal(list, `/api/messages?${params}`);
	assert.equal(counts, `/api/messages/counts?${new URLSearchParams({ mailboxId: START_AUTO_MAILBOX })}`);
	assert.equal(wantsAutoMailbox(list), true);
	assert.equal(wantsAutoMailbox(counts), true);
	assert.equal(isStartPartUrl(list) && isStartPartUrl(counts), true);
	assert.equal(defaultStartPlan("/sent", "UTC"), null);
	assert.equal(defaultStartPlan("/settings", "UTC"), null);
	// The page's defaults, read from its source: a change there must change the plan here too.
	const page = readFileSync(join(root, "src/components/messages/message-folder-page.tsx"), "utf8");
	assert.match(page, /limit: pageSize/);
	assert.match(page, /group: grouped \? "thread" : undefined/);
});

test("the server puts the mailbox in without touching the rest of the address", () => {
	const [list, counts] = defaultStartPlan("/inbox", "UTC");
	assert.equal(withMailboxId(list, "mbx_1"), INBOX);
	assert.equal(withMailboxId(counts, "mbx_1"), COUNTS);
	assert.equal(withMailboxId("/api/messages/counts", "mbx_1"), "/api/messages/counts");
	assert.equal(wantsAutoMailbox(INBOX), false);
	assert.equal(wantsAutoMailbox("/api/messages/counts"), false);
});

test("the mailbox chosen is the one the browser would open: the primary, else the first", () => {
	assert.equal(autoMailboxId({ mailboxes: [{ id: "a" }, { id: "b", isPrimary: true }] }), "b");
	assert.equal(autoMailboxId({ mailboxes: [{ id: "a" }, { id: "b" }] }), "a");
	assert.equal(autoMailboxId({ mailboxes: [] }), null);
	assert.equal(autoMailboxId({ error: "Unauthorized" }), null);
	assert.equal(autoMailboxId(null), null);
	assert.equal(autoMailboxId({ mailboxes: [{ id: 7 }] }), null);
});

test("a start-up request names only parts, and only a few", () => {
	const search = (parts) => new URLSearchParams(parts.map((part) => ["u", part]));
	assert.deepEqual(parseStartParts(search([INBOX, COUNTS])), [INBOX, COUNTS]);
	assert.deepEqual(parseStartParts(search([INBOX, INBOX])), [INBOX]);
	assert.deepEqual(parseStartParts(search([])), []);
	assert.equal(parseStartParts(search([INBOX, "/api/accounts"])), null);
	// What a page never remembers is not answered either: a search, a later page, a list by meaning.
	for (const extra of ["q=invoice", "title=invoice", "cursor=abc", "offset=25", "semantic=0"]) {
		assert.equal(parseStartParts(search([`${INBOX}&${extra}`])), null, extra);
	}
	assert.equal(parseStartParts(search([INBOX, "/api/messages/msg_1"])), null);
	const many = Array.from({ length: START_MAX_PARTS + 1 }, (_, index) => `/api/messages/counts?mailboxId=mbx_${index}`);
	assert.equal(parseStartParts(search(many)), null);
	assert.equal(parseStartParts(search(many.slice(1)))?.length, START_MAX_PARTS);
});

test("stored plans keep addresses only, per page, and forget the oldest", () => {
	let raw = writeStartPlan(null, "/inbox", [INBOX, `${INBOX}&q=secret`, COUNTS, "/api/auth/me"]);
	assert.deepEqual(JSON.parse(raw), { "/inbox": [INBOX, COUNTS] });
	assert.deepEqual(JSON.parse(writeStartPlan("not json", "/sent", [COUNTS])), { "/sent": [COUNTS] });
	for (let index = 0; index < START_MAX_PAGES + 3; index += 1)
		raw = writeStartPlan(raw, `/folders/f${index}`, [COUNTS]);
	raw = writeStartPlan(raw, "/folders/f5", [INBOX]);
	const pages = Object.keys(JSON.parse(raw));
	assert.equal(pages.length, START_MAX_PAGES);
	assert.equal(pages.at(-1), "/folders/f5");
	assert.equal(pages.includes("/inbox"), false);
});

/** The page as the server sends it: runs the inline script and returns what it asked for. */
function boot({ path = "/inbox", saved = {}, blockStorage = false, timeZone = "UTC" } = {}) {
	const dom = new JSDOM("<!doctype html><html><head></head><body></body></html>", {
		runScripts: "outside-only",
		url: `https://kite.test${path}`,
	});
	for (const [key, value] of Object.entries(saved)) dom.window.localStorage.setItem(key, value);
	if (blockStorage)
		Object.defineProperty(dom.window, "localStorage", {
			get() {
				throw new Error("blocked");
			},
		});
	const requests = [];
	dom.window.fetch = (url, init) => {
		requests.push({ url: String(url), init });
		return Promise.resolve({ ok: true, json: () => Promise.resolve({ parts: [] }) });
	};
	const RealFormat = Intl.DateTimeFormat;
	// The device's zone is `timeZone`; a zone asked for by name still resolves.
	function DateTimeFormat(locale, options) {
		return options?.timeZone ? new RealFormat(locale, options) : new RealFormat("en-US", { timeZone });
	}
	dom.window.Intl = { ...Intl, DateTimeFormat };
	dom.window.eval(startRequestScript);
	const parts = requests[0] ? new URL(requests[0].url, "https://kite.test").searchParams.getAll("u") : null;
	return { requests, parts, handle: dom.window[START_GLOBAL] };
}

test("the inline script asks for the Inbox's defaults in a browser that remembers nothing", async () => {
	const { requests, parts, handle } = boot({ timeZone: "Europe/Amsterdam" });
	assert.equal(requests.length, 1);
	assert.deepEqual(parts, defaultStartPlan("/inbox", "Europe/Amsterdam"));
	assert.equal(requests[0].url.startsWith("/api/start?"), true);
	assert.equal(requests[0].init.credentials, "same-origin");
	assert.equal(requests[0].init.headers["X-Time-Zone"], "Europe/Amsterdam");
	assert.deepEqual([...handle.urls], ["/api/auth/me", "/api/mailboxes", ...parts]);
	assert.deepEqual(JSON.parse(JSON.stringify(await handle.response)), { parts: [] });
	assert.equal(typeof handle.at, "number");
	// The server accepts exactly what the script sends.
	assert.deepEqual(parseStartParts(new URL(requests[0].url, "https://kite.test").searchParams), parts);
});

test("the inline script asks for the page's remembered addresses, with the saved time zone", () => {
	const sent = "/api/messages?timeZone=UTC&direction=outbound&status=sent&mailboxId=mbx_1&limit=25&group=thread";
	const saved = {
		[START_PLAN_STORAGE_KEY]: JSON.stringify({ "/sent": [sent, COUNTS], "/inbox": [INBOX] }),
		"kite-user-time-zone": JSON.stringify({ userId: "u", timeZone: "Asia/Tokyo" }),
	};
	const onSent = boot({ path: "/sent", saved });
	assert.deepEqual(onSent.parts, [sent, COUNTS]);
	assert.equal(onSent.requests[0].init.headers["X-Time-Zone"], "Asia/Tokyo");
	assert.deepEqual(boot({ path: "/inbox/msg_1", saved }).parts, [INBOX]);
});

test("the inline script does nothing on a page without a plan, and survives blocked or broken storage", () => {
	for (const path of ["/", "/login", "/settings/appearance", "/sent", "/calendar", "/d/token"]) {
		const { requests, handle } = boot({ path });
		assert.equal(requests.length, 0, path);
		assert.equal(handle, undefined, path);
	}
	assert.deepEqual(boot({ blockStorage: true }).parts, defaultStartPlan("/inbox", "UTC"));
	assert.equal(boot({ path: "/sent", blockStorage: true }).requests.length, 0);
	const broken = {
		[START_PLAN_STORAGE_KEY]: "{not json",
		"kite-user-time-zone": JSON.stringify({ timeZone: "Nowhere/None" }),
	};
	assert.deepEqual(boot({ saved: broken }).parts, defaultStartPlan("/inbox", "UTC"));
	assert.equal(
		boot({ path: "/sent", saved: { [START_PLAN_STORAGE_KEY]: JSON.stringify({ "/sent": [] }) } }).requests.length,
		0,
	);
});

test("a failed start-up request answers null, so every address is fetched as before", async () => {
	const dom = new JSDOM("<!doctype html>", { runScripts: "outside-only", url: "https://kite.test/inbox" });
	dom.window.fetch = () => Promise.resolve({ ok: false, status: 401, json: () => Promise.reject(new Error("unread")) });
	dom.window.eval(startRequestScript);
	assert.equal(await dom.window[START_GLOBAL].response, null);
	dom.window.fetch = () => Promise.reject(new Error("offline"));
	dom.window.eval(startRequestScript);
	assert.equal(await dom.window[START_GLOBAL].response, null);
});

function startWith(
	parts,
	urls = ["/api/auth/me", "/api/mailboxes", ...parts.map((part) => part.url)],
	response,
	user = null,
) {
	window[START_GLOBAL] = { at: performance.now(), user, urls, response: response ?? Promise.resolve({ parts }) };
}

test("the inline script says who the browser believed was signed in when the request left", () => {
	assert.equal(boot().handle.user, null);
	assert.equal(boot({ saved: { [SESSION_USER_STORAGE_KEY]: "user_a" } }).handle.user, "user_a");
	assert.equal(boot({ blockStorage: true }).handle.user, null);
});

test("parts are handed out only while the browser and the answer name the same user", async () => {
	const session = (id) => ({ url: "/api/auth/me", status: 200, body: { user: { id } } });
	const mail = { url: INBOX, status: 200, body: { messages: [] } };
	const parts = [session("user_a"), mail];
	assert.equal(startAnswerUser({ parts }), "user_a");
	assert.equal(startAnswerUser({ parts: [mail] }), null);
	assert.equal(startAnswerUser({ parts: [{ ...session("user_a"), status: 500 }] }), null);
	const key = (value) => (value === null ? stored.delete : stored.set).call(stored, SESSION_USER_STORAGE_KEY, value);
	try {
		key("user_a");
		startWith(parts, undefined, undefined, "user_a");
		assert.equal((await takeStartPart(INBOX, {})).status, 200);
		// Another tab switched the account, or signed out, before the parts were asked for.
		for (const now of ["user_b", null]) {
			key("user_a");
			startWith(parts, undefined, undefined, "user_a");
			key(now);
			assert.equal(takeStartPart(INBOX, {}), null);
			assert.equal(window[START_GLOBAL], null);
		}
		// ... or while a caller waited for the answer.
		key("user_a");
		let answer;
		startWith(parts, undefined, new Promise((resolve) => (answer = resolve)), "user_a");
		const waiting = takeStartPart(INBOX, {});
		key("user_b");
		answer({ parts });
		assert.equal(await waiting, null);
		// The answer is another user's than the key says, or does not say whose it is.
		for (const answered of [[session("user_b"), mail], [mail]]) {
			key("user_a");
			startWith(answered, undefined, undefined, "user_a");
			assert.equal(await takeStartPart(INBOX, {}), null);
			assert.equal(window[START_GLOBAL], null);
		}
		// A session from before the key was kept names nobody: as before, the cookie's answer is used.
		startWith(parts);
		key("legacy-session");
		assert.equal((await takeStartPart(INBOX, {})).status, 200);
	} finally {
		key(null);
		forgetStartRequest();
	}
});

test("an answer is handed out once, to a plain GET for exactly that address", async () => {
	assert.equal(takeStartPart(INBOX, {}), null);
	startWith([
		{ url: "/api/auth/me", status: 200, body: { user: { id: "u" } } },
		{ url: INBOX, status: 200, body: { messages: [{ id: "msg_1" }], total: 1 } },
		{ url: COUNTS, status: 404, body: { error: "Mailbox not found" } },
	]);
	assert.equal(takeStartPart("/api/branding", {}), null);
	assert.equal(takeStartPart(`${INBOX}&offset=25`, {}), null);
	assert.equal(takeStartPart(INBOX, { method: "POST" }), null);
	assert.equal(takeStartPart(INBOX, { body: "{}" }), null);
	const list = await takeStartPart(INBOX, { method: "get" });
	assert.equal(list.status, 200);
	assert.equal(list.headers.get("Content-Type"), "application/json");
	assert.deepEqual(await list.json(), { messages: [{ id: "msg_1" }], total: 1 });
	// A second request for the address, a refresh for example, reaches the server.
	assert.equal(takeStartPart(INBOX, {}), null);
	// A part keeps the status its own route gave it.
	const counts = await takeStartPart(COUNTS, {});
	assert.equal(counts.status, 404);
	assert.equal(counts.ok, false);
	assert.deepEqual(await (await takeStartPart("/api/auth/me", { cache: "no-store" })).json(), { user: { id: "u" } });
	// Asked for, but the server left it out: the caller fetches it.
	assert.equal(await takeStartPart("/api/mailboxes", {}), null);
	forgetStartRequest();
});

test("a part whose mailbox the server chose answers the address the browser then asks for", async () => {
	const [list, counts] = defaultStartPlan("/inbox", "UTC");
	const other = "/api/messages?timeZone=UTC&direction=inbound&status=received&mailboxId=mbx_9&limit=25&group=thread";
	startWith([{ url: other, status: 200, body: { messages: [] } }], ["/api/auth/me", "/api/mailboxes", list, counts]);
	// Another list of the mailbox was not asked for, so nothing waits for the start-up request.
	assert.equal(takeStartPart(`${other}&read=unread`, {}), null);
	// The browser remembered another mailbox than the server chose: no part answers it.
	assert.equal(await takeStartPart(INBOX, {}), null);
	assert.deepEqual(await (await takeStartPart(other, {})).json(), { messages: [] });
	forgetStartRequest();
});

test("an old, failed or abandoned start-up request answers nothing", async () => {
	startWith([{ url: INBOX, status: 200, body: {} }]);
	window[START_GLOBAL].at = performance.now() - START_MAX_AGE_MS - 1;
	assert.equal(takeStartPart(INBOX, {}), null);
	assert.equal(window[START_GLOBAL], null);

	startWith([], ["/api/auth/me", INBOX], Promise.resolve(null));
	assert.equal(await takeStartPart("/api/auth/me", {}), null);

	// The account changed while the answer was on its way.
	let answer;
	startWith([], ["/api/auth/me", INBOX], new Promise((resolve) => (answer = resolve)));
	const waiting = takeStartPart(INBOX, {});
	forgetStartRequest();
	answer({ parts: [{ url: INBOX, status: 200, body: {} }] });
	assert.equal(await waiting, null);

	// The session check gave up (its timeout, the boot watchdog): it fails as its own request would, and its retry
	// and every other caller go to the server.
	startWith([], ["/api/auth/me", INBOX], new Promise(() => {}));
	const controller = new AbortController();
	const session = takeStartPart("/api/auth/me", { signal: controller.signal });
	controller.abort(new DOMException("The start stalled", "TimeoutError"));
	await assert.rejects(session, { name: "TimeoutError" });
	assert.equal(window[START_GLOBAL], null);
	assert.equal(takeStartPart("/api/auth/me", {}), null);

	startWith([], ["/api/auth/me"], new Promise(() => {}));
	await assert.rejects(takeStartPart("/api/auth/me", { signal: AbortSignal.abort(new Error("gone")) }), /gone/);
	forgetStartRequest();
});

test("a part nobody took yet is not handed out after the mail changed", async () => {
	const unread = `${INBOX}&read=unread`;
	startWith([
		{ url: INBOX, status: 200, body: { messages: [{ id: "msg_1" }] } },
		{ url: unread, status: 200, body: { messages: [{ id: "msg_1" }] } },
	]);
	assert.equal((await takeStartPart(INBOX, {})).status, 200);
	// The person reads msg_1; the unread list of the page load still holds it.
	announceMailChanged();
	assert.equal(window[START_GLOBAL], null);
	assert.equal(takeStartPart(unread, {}), null);

	// A change while a caller still waits for the answer: that caller fetches the address itself too.
	let answer;
	startWith([], ["/api/auth/me", unread], new Promise((resolve) => (answer = resolve)));
	const waiting = takeStartPart(unread, {});
	announceMailChanged();
	answer({ parts: [{ url: unread, status: 200, body: {} }] });
	assert.equal(await waiting, null);
});

test("after a read mark the counts nobody took yet are asked for again, the list is not", async () => {
	startWith(
		[
			{ url: INBOX, status: 200, body: { messages: [] } },
			{ url: COUNTS, status: 200, body: { counts: {} } },
		],
		[INBOX, COUNTS],
	);
	for (const [type, listener] of listeners)
		if (type === "kite:message-counts-delta") listener(new CustomEvent(type, { detail: { inboxUnreadDelta: -1 } }));
	assert.equal(takeStartPart(COUNTS, {}), null);
	assert.equal((await takeStartPart(INBOX, {})).status, 200);
	assert.equal(startAnswersTaken(), null, "a refused part is no longer waited for");
	forgetStartRequest();
});

test("a refresh without a change of its own waits until the start-up answer is used, a change never does", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	t.mock.method(window, "setTimeout", (run, ms) => setTimeout(run, ms));
	t.mock.method(window, "clearTimeout", (id) => clearTimeout(id));
	const flush = () => new Promise((resolve) => setImmediate(resolve));
	/** Whether the refresh may go out yet. */
	const wait = () => {
		const state = { over: false };
		startAnswersTaken().then(() => (state.over = true));
		return state;
	};
	const INBOX_PART = { url: INBOX, status: 200, body: { messages: [] } };

	assert.equal(startAnswersTaken(), null, "no start-up request: the refresh goes out at once");

	// The socket opens before the page asked for its list: the list still comes from the start-up answer.
	startWith([INBOX_PART], ["/api/auth/me", INBOX, COUNTS]);
	let refresh = wait();
	assert.equal((await takeStartPart(INBOX, {})).status, 200);
	// A part the server left out: its caller asks the server, and nobody waits for it.
	assert.equal(await takeStartPart("/api/auth/me", {}), null);
	t.mock.timers.tick(1_000);
	await flush();
	assert.equal(refresh.over, false, "the counts are still to come");
	assert.equal(await takeStartPart(COUNTS, {}), null);
	t.mock.timers.tick(1_000);
	await flush();
	assert.equal(refresh.over, true);
	assert.equal(startAnswersTaken(), null, "nothing is left to wait for");
	forgetStartRequest();

	// A change drops the answer, whoever waits, and the refresh follows.
	startWith([INBOX_PART]);
	refresh = wait();
	announceMailChanged();
	assert.equal(takeStartPart(INBOX, {}), null);
	t.mock.timers.tick(1_000);
	await flush();
	assert.equal(refresh.over, true);

	// A failed start-up request holds nothing up.
	startWith([], ["/api/auth/me", INBOX], Promise.resolve(null));
	refresh = wait();
	assert.equal(await takeStartPart("/api/auth/me", {}), null);
	t.mock.timers.tick(1_000);
	await flush();
	assert.equal(refresh.over, true);

	// A part the page never asks for holds it up for a few seconds at most.
	startWith([INBOX_PART]);
	refresh = wait();
	t.mock.timers.tick(START_HAND_OUT_MS - 1);
	await flush();
	assert.equal(refresh.over, false);
	t.mock.timers.tick(1);
	await flush();
	assert.equal(refresh.over, true);
	forgetStartRequest();
});

test("after the first hand-out the other parts wait only a few seconds", async (t) => {
	const unread = `${INBOX}&read=unread`;
	const parts = [
		{ url: INBOX, status: 200, body: {} },
		{ url: COUNTS, status: 200, body: {} },
		{ url: unread, status: 200, body: {} },
	];
	let now = 1_000;
	t.mock.method(performance, "now", () => now);
	startWith(parts);
	// A slow load: the code arrives long after the request left, and the first part is still handed out.
	now += START_MAX_AGE_MS - 1;
	assert.equal((await takeStartPart(INBOX, {})).status, 200);
	now += START_HAND_OUT_MS;
	assert.equal((await takeStartPart(COUNTS, {})).status, 200);
	now += 1;
	assert.equal(takeStartPart(unread, {}), null);
	assert.equal(window[START_GLOBAL], null);
});

test("a part gets a time budget, and a slow or failing one is left out", async () => {
	assert.equal(await withinBudget(Promise.resolve("list"), 50), "list");
	assert.equal(await withinBudget(Promise.reject(new Error("broken")), 50), null);
	const started = Date.now();
	let finish;
	const slow = new Promise((resolve) => (finish = resolve));
	assert.equal(await withinBudget(slow, 30), null);
	assert.ok(Date.now() - started < 1_000);
	// Its late answer changes nothing.
	finish("late");
	await slow;
	// The other parts of the same answer are not held up by it.
	const answered = await Promise.all([Promise.resolve("session"), withinBudget(new Promise(() => {}), 20)]);
	assert.deepEqual(answered, ["session", null]);
});

test("the page's list and counts are remembered for its next start, and forgotten with the account", () => {
	const allCounts = "/api/messages/counts";
	noteStartUrl("/api/branding");
	noteStartUrl(allCounts);
	assert.equal(timers.length, 0, "nothing is saved before the page asked for its list");
	noteStartUrl(INBOX);
	noteStartUrl(INBOX);
	noteStartUrl(`${INBOX}&q=private+words`);
	noteStartUrl(COUNTS);
	noteStartUrl("/api/messages/msg_1/thread?detail=1");
	assert.equal(timers.length, 1);
	timers.shift()();
	// Under the folder the page loaded on (/inbox/msg_open), the list first.
	assert.deepEqual(JSON.parse(stored.get(START_PLAN_STORAGE_KEY)), { "/inbox": [INBOX, allCounts, COUNTS] });
	// What the page asks for later (another folder, a refresh) is not part of its start.
	noteStartUrl("/api/messages?timeZone=UTC&status=archived&mailboxId=mbx_1&limit=25&group=thread");
	assert.equal(timers.length, 0);
	clearStartPlan();
	assert.equal(stored.has(START_PLAN_STORAGE_KEY), false);
});

test("the start-up request reads the primary, as the session check it carries does", () => {
	const mode = (path) => d1SessionMode(new Request(`https://kite.test${path}`));
	assert.equal(mode("/api/start?u=%2Fapi%2Fmessages%2Fcounts"), "primary");
	assert.equal(mode("/api/auth/me"), "primary");
	assert.equal(mode("/api/messages?status=received"), "replica");
});

test("the root layout sends the start-up request before the app's own scripts, with the page's nonce", () => {
	const layout = readFileSync(join(root, "src/app/layout.tsx"), "utf8");
	assert.match(layout, /<script nonce=\{nonce\} dangerouslySetInnerHTML=\{\{ __html: startRequestScript \}\} \/>/);
	assert.ok(layout.indexOf("legacyStorageMigrationScript }}") < layout.indexOf("startRequestScript }}"));
});
