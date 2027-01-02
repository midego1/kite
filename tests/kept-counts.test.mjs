import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { bundleModules } from "./support/modules-bundle.mjs";

// The counts a view starts from (the tab's kept copy) after every kind of change: they must be what the counts on
// screen were a moment before, without another request.

const dom = new JSDOM("<div id='root'></div>", { url: "https://kite.test/inbox" });
for (const [key, value] of Object.entries({
	window: dom.window,
	document: dom.window.document,
	localStorage: dom.window.localStorage,
	CustomEvent: dom.window.CustomEvent,
	IS_REACT_ACT_ENVIRONMENT: true,
}))
	Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });

const m = await bundleModules(
	"kite-kept-counts-",
	[
		["fetchMessageCounts, clearMessageClientState", "src/hooks/utils.ts"],
		["startCountsChange", "src/hooks/counts-changes.ts"],
		["useMessageCounts", "src/hooks/use-message-counts.ts"],
		["getRowUnreadChange, reverseCountsDelta", "src/lib/messages/thread-unread-utils.ts"],
	],
	{ sourcemap: false },
);

/** The server: what it counts now, and every request it got. `hold` keeps answers back until released. */
let server;
globalThis.fetch = async (url) => {
	const scope = new URL(url, "https://kite.test").searchParams;
	const key = scope.get("mailboxId") ?? scope.get("mailboxIds") ?? "all";
	server.asked.push(key);
	// Counted when the request arrives; `countLate` counts when the answer leaves.
	let unread = { ...server.unread };
	if (server.held) await server.held;
	if (server.countLate) unread = { ...server.unread };
	const ids = key === "all" ? Object.keys(unread) : key.split(",");
	const sum = ids.reduce((total, id) => total + unread[id], 0);
	return Response.json({
		counts: {
			folders: {
				inbox: { total: 50, unread: sum },
				starred: { total: 5, unread: 2 },
				snoozed: { total: 3, unread: 3 },
			},
			customFolders: { fld_1: { total: 4, unread: 4 } },
			mailboxes: ids.map((id) => ({
				mailboxId: id,
				total: 50,
				unread: unread[id],
				inbox: 50,
				folders: { inbox: { total: 50, unread: unread[id] } },
			})),
		},
	});
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const inbox = async (scope) => (await m.fetchMessageCounts(scope))?.folders.inbox.unread;
function hold() {
	let release;
	server.held = new Promise((resolve) => (release = resolve));
	return () => {
		server.held = null;
		release();
	};
}

test.beforeEach(() => {
	m.clearMessageClientState();
	server = { unread: { mb_1: 12, mb_2: 5 }, asked: [], held: null, countLate: false };
});

const ROW = {
	id: "msg_1",
	mailboxId: "mb_1",
	folderId: null,
	direction: "inbound",
	status: "received",
	read: false,
	starred: false,
	snoozedUntil: null,
};
const readOne = m.getRowUnreadChange(ROW, true);

async function mountCounts(t, scope) {
	const node = document.createElement("div");
	const root = createRoot(node);
	const seen = [];
	function View() {
		seen.push(m.useMessageCounts(scope).counts.folders.inbox.unread);
		return null;
	}
	t.after(() => act(() => root.unmount()));
	await act(async () => {
		root.render(createElement(View));
		await tick();
	});
	return seen;
}

test("a view opened after an email was read starts from the new count, without a request", async (t) => {
	const first = await mountCounts(t, null);
	assert.equal(first.at(-1), 17);
	await act(async () => m.startCountsChange(readOne)());
	assert.equal(first.at(-1), 16);
	const second = await mountCounts(t, null);
	assert.equal(second.at(-1), 16);
	assert.equal(second.includes(17), false, "the number from before is never shown");
	assert.deepEqual(server.asked, ["all"]);
});

test("after a change of scope its own counts are empty until they arrive; a refresh keeps them", async (t) => {
	const node = document.createElement("div");
	const root = createRoot(node);
	t.after(() => act(() => root.unmount()));
	// A refresh waits while the tab is hidden, which jsdom's page says it is.
	Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
	t.after(() => delete document.visibilityState);
	let shown;
	function View({ scope }) {
		const { counts, ownCounts } = m.useMessageCounts(scope);
		shown = [counts.folders.inbox.unread, ownCounts.folders.inbox.unread];
		return null;
	}
	const show = (scope) =>
		act(async () => {
			root.render(createElement(View, { scope }));
			await tick();
		});
	await show("mb_1");
	assert.deepEqual(shown, [12, 12]);
	let release = hold();
	await show("mb_2");
	assert.deepEqual(shown, [12, 0], "the previous mailbox's are not the new one's own");
	await act(async () => {
		release();
		await tick();
	});
	assert.deepEqual(shown, [5, 5]);
	release = hold();
	await act(async () => {
		window.dispatchEvent(new window.CustomEvent("kite:messages-changed"));
		await new Promise((resolve) => setTimeout(resolve, 200));
	});
	assert.deepEqual(server.asked, ["mb_1", "mb_2", "mb_2"]);
	assert.deepEqual(shown, [5, 5]);
	await act(async () => {
		release();
		await tick();
	});
});

test("every kept scope with the mailbox moves, the others do not", async () => {
	for (const scope of [null, "mb_1", "mb_2", "mb_1,mb_2"]) await inbox(scope);
	m.startCountsChange(readOne)();
	assert.equal(await inbox(null), 16);
	assert.equal(await inbox("mb_1"), 11);
	assert.equal(await inbox("mb_2"), 5);
	assert.equal(await inbox("mb_1,mb_2"), 16);
	const { mailboxes } = await m.fetchMessageCounts(null);
	assert.deepEqual(
		mailboxes.map((count) => [count.unread, count.folders.inbox.unread]),
		[
			[11, 11],
			[5, 5],
		],
	);
	assert.equal(server.asked.length, 4);
});

test("several marks add up, marking unread adds, and what did not go through is taken back", async () => {
	await inbox("mb_1");
	m.startCountsChange(readOne)();
	const landed = m.startCountsChange(readOne);
	assert.equal(await inbox("mb_1"), 10);
	landed(m.reverseCountsDelta(readOne));
	assert.equal(await inbox("mb_1"), 11);
	landed(m.reverseCountsDelta(readOne));
	assert.equal(await inbox("mb_1"), 11, "once");
	m.startCountsChange(m.getRowUnreadChange({ ...ROW, read: true }, false))();
	assert.equal(await inbox("mb_1"), 12);
	assert.equal(server.asked.length, 1);
});

for (const countLate of [false, true])
	test(`an answer that a read mark crossed counts it once (${countLate ? "counted after" : "counted before"} the mark)`, async () => {
		server.countLate = countLate;
		const release = hold();
		const answer = inbox("mb_1");
		await tick();
		const landed = m.startCountsChange(readOne);
		server.unread.mb_1 = 11;
		release();
		await tick();
		landed();
		assert.equal(await answer, 11);
		assert.equal(await inbox("mb_1"), 11, "and that is what is kept");
		assert.equal(server.asked.length, 2, "the crossed answer is replaced by one more");
	});

test("a request made while a mark is on its way waits for it instead of asking twice", async () => {
	const landed = m.startCountsChange(readOne);
	const answer = inbox("mb_1");
	await tick();
	assert.deepEqual(server.asked, []);
	server.unread.mb_1 = 11;
	landed();
	assert.equal(await answer, 11);
	assert.deepEqual(server.asked, ["mb_1"]);
});

test("another account's counts are left alone by a mark of the account before it", async () => {
	await inbox("mb_1");
	const landed = m.startCountsChange(readOne);
	const waiting = inbox("mb_1,mb_2");
	m.clearMessageClientState();
	server.unread = { mb_1: 30, mb_2: 0 };
	assert.equal(await inbox("mb_1"), 30);
	landed(m.reverseCountsDelta(readOne));
	assert.equal(await inbox("mb_1"), 30);
	assert.equal(await waiting, undefined);
	assert.deepEqual(
		server.asked,
		["mb_1", "mb_1"],
		"what waited for the old account's mark is not asked as the new one",
	);
});

test("a move, a delete, a snooze and their Undo drop what is kept, so the next view asks once", async () => {
	await inbox("mb_1");
	m.startCountsChange(readOne)();
	server.unread.mb_1 = 9;
	window.dispatchEvent(new window.CustomEvent("kite:messages-changed", { detail: { changedIds: ["msg_2"] } }));
	assert.equal(await inbox("mb_1"), 9);
	assert.equal(server.asked.length, 2);
});

test("a row moves every number that counts it, whichever list it is in", async () => {
	const after = async (row, readValue = true) => {
		m.clearMessageClientState();
		await m.fetchMessageCounts(null);
		m.startCountsChange(m.getRowUnreadChange({ ...ROW, ...row }, readValue))();
		const { folders, customFolders, mailboxes } = await m.fetchMessageCounts(null);
		return [
			folders.inbox.unread,
			folders.starred.unread,
			folders.snoozed.unread,
			customFolders.fld_1.unread,
			mailboxes[0].unread,
		];
	};
	assert.deepEqual(await after({}), [16, 2, 3, 4, 11]);
	assert.deepEqual(await after({ starred: true }), [16, 1, 3, 4, 11]);
	assert.deepEqual(await after({ folderId: "fld_1" }), [17, 2, 3, 3, 11]);
	assert.deepEqual(await after({ snoozedUntil: "2999-01-01T00:00:00.000Z" }), [17, 2, 2, 4, 11]);
	assert.deepEqual(await after({ snoozedUntil: "2001-01-01T00:00:00.000Z" }), [16, 2, 3, 4, 11]);
	// A conversation of three, two of them unread; which of them has the star is not known.
	const thread = { starred: true, threadMessageIds: ["a", "b", "c"], threadUnread: 2, threadInboundCount: 3 };
	assert.deepEqual(await after(thread), [15, 2, 3, 4, 10]);
	assert.deepEqual(await after({ ...thread, threadUnread: 0 }, false), [20, 2, 3, 4, 15]);
	assert.equal(m.getRowUnreadChange({ ...ROW, read: true }, true), null);
	assert.equal(m.getRowUnreadChange({ ...ROW, direction: "outbound" }, true), null);
});
