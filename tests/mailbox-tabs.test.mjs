import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { bundleModules, root } from "./support/modules-bundle.mjs";

// The mailbox tabs over the glass list and the parts drawn with them: the keys, the counts under the names, the lanes'
// tabs, the strip beside them, and the reader's one-line head.
const m = await bundleModules("kite-mailbox-tabs-", [
	["ALL_TAB, tabCounts, tabForKey, tabRoom", "src/components/messages/mailbox-tabs-utils.ts"],
	["laneTabWidth", "src/components/messages/mailbox-lanes-utils.ts"],
	["readerTime, shortRecipients", "src/components/messages/glass-message-head-utils.ts"],
	["readStoredSwitch", "src/components/messages/use-stored-switch.ts"],
	["groupListSections", "src/components/messages/message-list-sections-utils.ts"],
	["buildListPager, isPagerShown", "src/components/messages/message-list-pager-utils.ts"],
	["mailboxToShow", "src/components/mailbox-provider-utils.ts"],
	[
		"railWidth, readAccountSidebarMinimal, readInitialSidebarMinimal, saveInitialSidebarMinimal, sidebarMinimalKey",
		"src/components/sidebar-state-utils.ts",
	],
]);

/** A browser's localStorage for one test. */
function storage(t, stored = {}) {
	const values = new Map(Object.entries(stored));
	globalThis.window = { innerWidth: 1440, matchMedia: () => ({ matches: false }) };
	globalThis.localStorage = new Proxy(
		{
			getItem: (key) => values.get(key) ?? null,
			setItem: (key, value) => values.set(key, String(value)),
		},
		{ ownKeys: () => [...values.keys()], getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) },
	);
	t.after(() => {
		delete globalThis.window;
		delete globalThis.localStorage;
	});
	return values;
}

test("arrows walk the tabs and wrap, Home and End go to the ends, other keys do nothing", () => {
	assert.equal(m.tabForKey("ArrowRight", 0, 5), 1);
	assert.equal(m.tabForKey("ArrowRight", 4, 5), 0);
	assert.equal(m.tabForKey("ArrowLeft", 0, 5), 4);
	assert.equal(m.tabForKey("Home", 3, 5), 0);
	assert.equal(m.tabForKey("End", 1, 5), 4);
	for (const key of ["ArrowDown", "Enter", " ", "Tab", "j"]) assert.equal(m.tabForKey(key, 1, 5), null, key);
	assert.equal(m.tabForKey("End", 0, 0), null);
});

const counts = [
	{ mailboxId: "a", total: 9, unread: 9, folders: { inbox: { total: 9, unread: 7 }, drafts: { total: 2, unread: 0 } } },
	{ mailboxId: "b", total: 4, unread: 1, folders: { inbox: { total: 4, unread: 1 } } },
	{ mailboxId: "c", total: 3, unread: 0, folders: { inbox: { total: 3, unread: 0 } } },
];
const lines = (options) =>
	m.tabCounts({ counts, mailboxIds: ["a", "b", "c"], hiddenMailboxIds: [], folder: "inbox", ...options });

test("each tab says what its mailbox holds in this folder, and the first adds them up", () => {
	assert.deepEqual(lines(), { [m.ALL_TAB]: "8 unread", a: "7 unread", b: "1 unread", c: "All read" });
	assert.deepEqual(lines({ folder: "drafts" }), {
		[m.ALL_TAB]: "2 drafts",
		a: "2 drafts",
		b: "0 drafts",
		c: "0 drafts",
	});
});

test("a mailbox left out of All mailboxes keeps its own tab but not its part of the sum", () => {
	assert.deepEqual(lines({ hiddenMailboxIds: ["a"] }), {
		[m.ALL_TAB]: "1 unread",
		a: "7 unread",
		b: "1 unread",
		c: "All read",
	});
});

test("nothing is said before the counts arrive, never a wrong All read", () => {
	assert.deepEqual(lines({ counts: null }), { [m.ALL_TAB]: null, a: null, b: null, c: null });
	// A mailbox the answer does not mention holds nothing.
	assert.equal(lines({ mailboxIds: ["a", "new"] }).new, "All read");
});

test("a tab keeps room for three digits and for the line without one, whatever the folder counts", () => {
	assert.equal(m.tabRoom("inbox"), "999 unread\nAll read");
	assert.equal(m.tabRoom("drafts"), "999 drafts\n0 drafts");
	// The room is what the counts are written as, so no other wording can outgrow it unseen.
	const most = [{ mailboxId: "a", folders: { inbox: { total: 999, unread: 999 } } }];
	assert.equal(lines({ counts: most, mailboxIds: ["a"] }).a, m.tabRoom("inbox").split("\n")[0]);
});

test("a chosen mailbox that is gone gives way to the primary one, then the first, and to none only without any", () => {
	const [sales, home, support] = [
		{ id: "sales", isPrimary: false },
		{ id: "home", isPrimary: true },
		{ id: "support", isPrimary: false },
	];
	assert.equal(m.mailboxToShow([sales, home, support], "support"), support);
	for (const chosen of ["gone", null, undefined]) assert.equal(m.mailboxToShow([sales, home, support], chosen), home);
	assert.equal(m.mailboxToShow([sales, support], "gone"), sales);
	assert.equal(m.mailboxToShow([], "gone"), null);
});

test("the line under the rows is there for every page of several, also while one loads and at the last", () => {
	const pager = (offset, shown, total, isLoading = false) =>
		m.buildListPager({
			range: { start: offset + 1, end: offset + shown, total },
			offset,
			limit: 25,
			shown,
			total,
			isLoading,
			nextCursor: null,
			setOffset: () => {},
			setPageCursors: () => {},
		});
	assert.equal(pager(0, 25, 26).several, true);
	assert.equal(pager(25, 1, 26).several, true);
	assert.equal(pager(25, 0, 0).several, true);
	assert.equal(pager(0, 25, 25).several, false);
	assert.equal(pager(0, 0, 0).several, false);
	// The classic pager goes while a page loads, since both its arrows are off then; the glass line stays.
	assert.equal(m.isPagerShown(pager(25, 25, 60, true), false), false);
	assert.equal(pager(25, 25, 60, true).several, true);
});

test("a lane's tab grows with its name, between a smallest and a widest", () => {
	assert.equal(m.laneTabWidth("Hello"), 9.5);
	assert.equal(m.laneTabWidth("Support and returns"), 12.5);
	assert.equal(m.laneTabWidth("Customer support for the whole of Europe"), 15);
	assert.ok(m.laneTabWidth("") >= 9.5);
	// Counted in characters, not in UTF-16 units.
	assert.equal(m.laneTabWidth("🪁".repeat(16)), 11);
});

const mailbox = (id, localPart, displayName) => ({
	id,
	domainId: "d",
	localPart,
	hostname: "example.com",
	displayName,
});
const mailboxes = [mailbox("a", "support", "Support"), mailbox("b", "billing", null)];

test("the reader says who a message went to by name, and by its own names for your mailboxes", () => {
	const to = (toAddr, ccAddr) => m.shortRecipients({ toAddr, ccAddr }, mailboxes);
	assert.equal(to("Support@Example.com"), "Support");
	assert.equal(to('"Nora Demo" <support@example.com>'), "Support");
	assert.equal(to("Nora Demo <nora@example.net>", "support@example.com"), "Nora Demo, Support");
	assert.equal(
		to("a@x.example, b@x.example, Cem Demo <c@x.example>, d@x.example", "e@x.example").split(", ").length,
		4,
		"three names and how many more",
	);
	assert.match(to("a@x.example, b@x.example, c@x.example, d@x.example", "e@x.example"), /, \+2$/);
	assert.equal(to(null), "");
});

test("the reader's time is short for today, and says the year once it is another one", () => {
	const now = new Date("2026-12-23T12:36:00Z");
	const today = m.readerTime("2026-12-23T09:15:00Z", now);
	assert.equal(today.line, today.narrow);
	assert.doesNotMatch(today.line, /Dec|2026/);
	const thisYear = m.readerTime("2026-12-02T09:15:00Z", now);
	assert.match(thisYear.line, /Dec/);
	assert.match(thisYear.line, /15/);
	assert.doesNotMatch(thisYear.line, /2026/);
	assert.doesNotMatch(thisYear.narrow, /15/);
	const lastYear = m.readerTime("2025-12-02T09:15:00Z", now);
	assert.match(lastYear.line, /2025/);
	for (const time of [today, thisYear, lastYear]) assert.match(time.complete, /202[56].*15/);
});

test("a glass conversation starts with the oldest message until someone chooses, a classic one with the newest", async (t) => {
	const key = "kite-latest-messages-first";
	const values = storage(t);
	const newestFirst = (glass) => m.readStoredSwitch(key, !glass);
	assert.equal(newestFirst(true), false);
	assert.equal(newestFirst(false), true);
	for (const [stored, first] of [
		["on", true],
		["off", false],
	]) {
		values.set(key, stored);
		assert.equal(newestFirst(true), first, "a choice made in either design counts in both");
		assert.equal(newestFirst(false), first);
	}
	const hook = await readFile(join(root, "src/components/messages/use-latest-messages-first.ts"), "utf8");
	assert.match(hook, /useStoredSwitch\(STORAGE_KEY, CHANGE_EVENT, !useGlass\(\)\)/);
});

test("the glass menu starts as its strip and the classic one expanded, each remembering its own choice", (t) => {
	// What signing in to the classic design writes down for everyone says nothing about the strip.
	const values = storage(t, { "kite-sidebar-minimal": "false", "kite-sidebar-minimal:user-1": "false" });
	assert.equal(m.readInitialSidebarMinimal(false), false);
	assert.equal(m.readInitialSidebarMinimal(true), true);
	assert.equal(m.readAccountSidebarMinimal("user-1", true), true);
	assert.equal(values.has(`${m.sidebarMinimalKey(true)}:user-1`), false, "a default is not written down as a choice");
	m.saveInitialSidebarMinimal(false, true);
	assert.equal(m.readInitialSidebarMinimal(true), false, "widened by hand it stays wide");
	assert.equal(m.readAccountSidebarMinimal("user-1", true), false);
	values.set("kite-sidebar-minimal", "true");
	assert.equal(m.readInitialSidebarMinimal(true), false);
	assert.equal(m.readInitialSidebarMinimal(false), true);
	assert.ok(m.railWidth(true) > m.railWidth(false), "room for a word under each icon");
});

test("the glass list starts with its starred mail and names only what follows it", () => {
	const plain = [{ id: "1", starred: false }];
	const mixed = [...plain, { id: "2", starred: true }];
	const labels = (messages, glass) => m.groupListSections(messages, true, glass).map((section) => section.label);
	assert.deepEqual(labels(plain, true), [null]);
	assert.deepEqual(labels(plain, false), ["Primary"]);
	// A heading over the first email would push it down, and the star on the row already says what it is.
	assert.deepEqual(labels(mixed, true), [null, "Primary"]);
	assert.deepEqual(labels(mixed, false), ["Pinned", "Primary"]);
	assert.deepEqual(
		m.groupListSections(mixed, true, true).map((section) => section.messages.map((message) => message.id)),
		[["2"], ["1"]],
	);
});
