import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

// Opening a message must cost little and the messages next to it are fetched ahead: the reader measures nothing
// while it draws, asks for a per-account setting once, and finds Older and Newer in the cache when it steps there.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = makeBundleDirectory("kite-reader-fetch-ahead-");
after(() => rmSync(directory, { recursive: true, force: true }));

const storage = new Map();
const listeners = new Map();
globalThis.window = {
	addEventListener: (name, listener) => listeners.set(name, [...(listeners.get(name) ?? []), listener]),
	removeEventListener() {},
	dispatchEvent() {},
};
const announce = (name, detail) => (listeners.get(name) ?? []).forEach((listener) => listener({ detail }));
globalThis.localStorage = {
	getItem: (key) => (storage.has(key) ? storage.get(key) : null),
	setItem: (key, value) => storage.set(key, String(value)),
	removeItem: (key) => storage.delete(key),
};
globalThis.window.localStorage = globalThis.localStorage;
const switchTo = (userId) => storage.set("kite-session-user", userId);

/** Every fetch waits until the test answers it. */
const pending = [];
globalThis.fetch = (input, init) =>
	new Promise((resolve) => {
		pending.push({
			url: String(input),
			method: init?.method ?? "GET",
			answer: (body, status = 200) => resolve(new Response(JSON.stringify(body), { status })),
		});
	});
const settle = async () => {
	for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve));
};
const answer = async (index, body, status) => {
	pending[index].answer(body, status);
	await settle();
};

await build({
	stdin: {
		contents: `
			export * from "./src/lib/messages/detail-cache.ts";
			export * from "./src/components/messages/reader-thread.ts";
			export * from "./src/components/messages/use-navigation-neighbours.ts";
			export * from "./src/components/messages/message-detail-navigation-utils.ts";
			export * from "./src/components/messages/use-show-full-recipient-addresses-utils.ts";
			export * from "./src/components/message-actions/reader-toolbar-overflow-utils.ts";
			export * from "./src/app/(dashboard)/inbox/[messageId]/message-content-scroll-utils.ts";
			export { attributesChanged } from "./src/components/glass/pixel-sky-utils.ts";
			export { getUserTimeZone } from "./src/lib/time/utils.ts";
		`,
		resolveDir: root,
		sourcefile: "reader-fetch-ahead-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	absWorkingDir: root,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
	external: ["react", "react-dom"],
});
const reader = await import(pathToFileURL(join(directory, "entry.mjs")).href);

const row = (id, subject) => ({ id, subject, read: false, textBody: subject, htmlBody: null, attachments: [] });
/** What `/thread?detail=1` answers for a message in a conversation of its own. */
const thread = (id, subject) => ({ threadId: `t-${id}`, messages: [row(id, subject)], opened: { message: null } });

beforeEach(() => {
	pending.length = 0;
	reader.clearMessageDetailCache();
	switchTo(`user-${Math.random()}`);
});

test("a message fetched ahead is in the cache, marked so the reader still takes its own answer", async () => {
	reader.warmNeighbourThread("m-1");
	assert.equal(pending.length, 1);
	assert.match(pending[0].url, /\/api\/messages\/m-1\/thread\?detail=1$/);
	await answer(0, thread("m-1", "Fetched ahead"));
	const cached = reader.getCachedMessageDetail("m-1");
	assert.equal(cached.message.subject, "Fetched ahead");
	assert.equal(cached.body.textBody, "Fetched ahead");
	assert.equal(cached.warmed, true);
	assert.equal(reader.getCachedConversation("m-1").length, 1);
});

test("fetching ahead asks once, and never for a message the cache holds", async () => {
	reader.warmNeighbourThread("m-2");
	reader.warmNeighbourThread("m-2");
	assert.equal(pending.length, 1);
	await answer(0, thread("m-2", "Held"));
	reader.warmNeighbourThread("m-2");
	assert.equal(pending.length, 1);
});

test("the reader that steps to a message takes the request made ahead over", async () => {
	reader.warmNeighbourThread("m-3");
	const taken = reader.fetchReaderThread("m-3");
	assert.equal(pending.length, 1);
	await answer(0, thread("m-3", "One request"));
	assert.equal((await taken).data.messages[0].subject, "One request");
});

test("the click that opens a message fetched ahead moments ago asks nothing more", async () => {
	reader.warmNeighbourThread("m-3b");
	reader.warmReaderThread("m-3b");
	const taken = reader.fetchReaderThread("m-3b");
	assert.equal(pending.length, 1);
	await answer(0, thread("m-3b", "Still one request"));
	assert.equal((await taken).ok, true);
});

test("an answer made ahead never replaces the one the reader stored meanwhile", async () => {
	reader.warmNeighbourThread("m-4");
	reader.rememberMessageDetail(
		"m-4",
		{ message: row("m-4", "The reader's own"), body: { textBody: "x", htmlBody: null } },
		localStorage.getItem("kite-session-user"),
	);
	await answer(0, thread("m-4", "Fetched ahead"));
	const cached = reader.getCachedMessageDetail("m-4");
	assert.equal(cached.message.subject, "The reader's own");
	assert.equal(cached.warmed, undefined);
});

test("a failed fetch ahead keeps nothing", async () => {
	reader.warmNeighbourThread("m-5");
	await answer(0, { error: "Not found" }, 404);
	assert.equal(reader.getCachedMessageDetail("m-5"), undefined);
});

test("the request made on arrival at a neighbour is the one asked ahead", () => {
	const base = "folder=inbox&group=thread";
	// Not opened unread before: the others only.
	assert.equal(reader.steppedRequestPath(base, "m-2", ["m-1"]), reader.navigationRequestPath(base, "m-2", ["m-1"]));
	// Opened unread earlier in the visit: it keeps its place, named last.
	assert.equal(
		reader.steppedRequestPath(base, "m-1", ["m-1", "m-3"]),
		reader.navigationRequestPath(base, "m-1", ["m-3", "m-1"]),
	);
	assert.equal(reader.steppedRequestPath(base, "m-2", []), reader.navigationRequestPath(base, "m-2", []));
});

test("neighbours asked ahead hold only while nothing but their own unread messages was read", () => {
	const path = reader.navigationRequestPath("folder=inbox", "m-2", ["m-1", "m-7"]);
	assert.equal(reader.warmedAnswerHolds(path, ["m-1"]), true);
	assert.equal(reader.warmedAnswerHolds(path, ["m-1", "m-7"]), true);
	assert.equal(reader.warmedAnswerHolds(path, ["m-9"]), false);
	assert.equal(reader.warmedAnswerHolds(path, []), false);
	assert.equal(reader.warmedAnswerHolds(path, undefined), false);
	assert.equal(reader.warmedAnswerHolds(reader.navigationRequestPath("folder=inbox", "m-2", []), ["m-1"]), false);
});

test("neighbours are asked ahead once per path, and again after the mail changed", async () => {
	const path = reader.navigationRequestPath("folder=inbox", "m-2", ["m-1"]);
	reader.warmNavigationNeighbours(path);
	reader.warmNavigationNeighbours(path);
	assert.equal(pending.length, 1);
	assert.equal(pending[0].url, path);
	// Reading the message the request counted as unread moves nothing.
	announce("kite:messages-changed", { readIds: ["m-1"] });
	reader.warmNavigationNeighbours(path);
	assert.equal(pending.length, 1);
	// Anything else may have moved the order.
	announce("kite:messages-changed", null);
	reader.warmNavigationNeighbours(path);
	assert.equal(pending.length, 2);
});

test("the recipient address setting is asked for once per account", async () => {
	assert.equal(reader.knownShowFullRecipientAddresses(), undefined);
	const first = reader.loadShowFullRecipientAddresses();
	const second = reader.loadShowFullRecipientAddresses();
	assert.equal(pending.length, 1);
	await answer(0, { enabled: true });
	assert.equal(await first, true);
	assert.equal(await second, true);
	assert.equal(reader.knownShowFullRecipientAddresses(), true);
	assert.equal(await reader.loadShowFullRecipientAddresses(), true);
	assert.equal(pending.length, 1);

	// Another account's choice is its own.
	switchTo("someone-else");
	assert.equal(reader.knownShowFullRecipientAddresses(), undefined);
	const other = reader.loadShowFullRecipientAddresses();
	assert.equal(pending.length, 2);
	await answer(1, { enabled: false });
	assert.equal(await other, false);
});

test("a change of the setting in this tab is what the next reader starts with", async () => {
	const saving = reader.updateShowFullRecipientAddresses(true);
	assert.equal(pending[0].method, "PATCH");
	await answer(0, { enabled: true });
	assert.equal(await saving, true);
	assert.equal(reader.knownShowFullRecipientAddresses(), true);
	assert.equal(await reader.loadShowFullRecipientAddresses(), true);
	assert.equal(pending.length, 1);
});

test("a failed request for the setting is asked again", async () => {
	const failed = reader.loadShowFullRecipientAddresses();
	await answer(0, { error: "Unavailable" }, 500);
	await assert.rejects(failed, /Unavailable/);
	assert.equal(reader.knownShowFullRecipientAddresses(), undefined);
	void reader.loadShowFullRecipientAddresses().catch(() => undefined);
	assert.equal(pending.length, 2);
});

test("the toolbar starts from what fitted last time", () => {
	const ids = ["reply", "archive", "snooze"];
	assert.deepEqual([...reader.initialVisibleActions("never-measured", ids)], ids);
	assert.equal(reader.hasVisibleActions("narrow"), false);
	reader.rememberVisibleActions("narrow", new Set(["reply", "snooze"]));
	assert.equal(reader.hasVisibleActions("narrow"), true);
	assert.deepEqual([...reader.initialVisibleActions("narrow", ids)], ["reply", "snooze"]);
	// Only actions this toolbar has: a draft has no Reply.
	assert.deepEqual([...reader.initialVisibleActions("narrow", ["archive", "snooze"])], ["snooze"]);
	assert.equal(reader.sameActions(new Set(["a", "b"]), new Set(["b", "a"])), true);
	assert.equal(reader.sameActions(new Set(["a", "b"]), new Set(["a"])), false);
	assert.equal(reader.sameActions(new Set(["a"]), new Set(["b"])), false);
});

test("the reader's pane is scrolled back only when it was seen scrolled", () => {
	const pane = {};
	assert.equal(reader.needsScrollReset({ element: null, top: 0 }, pane), false);
	assert.equal(reader.needsScrollReset({ element: pane, top: 0 }, pane), false);
	assert.equal(reader.needsScrollReset({ element: pane, top: 120 }, pane), true);
	// A pane drawn anew starts at its top by itself.
	assert.equal(reader.needsScrollReset({ element: {}, top: 120 }, pane), false);
});

test("an attribute written with its own value is no theme change", () => {
	const now = { class: "dark", "data-design": "glass" };
	const current = (name) => now[name] ?? null;
	assert.equal(reader.attributesChanged([{ attributeName: "data-design", oldValue: "glass" }], current), false);
	assert.equal(reader.attributesChanged([{ attributeName: "class", oldValue: "" }], current), true);
	assert.equal(
		reader.attributesChanged(
			[
				{ attributeName: "data-design", oldValue: "glass" },
				{ attributeName: "class", oldValue: "light" },
			],
			current,
		),
		true,
	);
	assert.equal(reader.attributesChanged([{ attributeName: "data-design", oldValue: null }], current), true);
	assert.equal(reader.attributesChanged([], current), false);
});

test("the stored time zone is read again when it changes", () => {
	storage.set("kite-user-time-zone", JSON.stringify({ timeZone: "Europe/Amsterdam" }));
	assert.equal(reader.getUserTimeZone(), "Europe/Amsterdam");
	assert.equal(reader.getUserTimeZone(), "Europe/Amsterdam");
	storage.set("kite-user-time-zone", JSON.stringify({ timeZone: "Asia/Tokyo" }));
	assert.equal(reader.getUserTimeZone(), "Asia/Tokyo");
	storage.set("kite-user-time-zone", JSON.stringify({ timeZone: "Not/A_Zone" }));
	assert.equal(reader.getUserTimeZone(), Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
	storage.delete("kite-user-time-zone");
	assert.equal(reader.getUserTimeZone(), Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
});
