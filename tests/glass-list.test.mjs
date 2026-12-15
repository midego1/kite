import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

const {
	rowReadCounts,
	readMarkShare,
	readMarkLabel,
	readMarkSector,
	countsLine,
	countedTotal,
	emptyCopy,
	holdDrawerHandoff,
	runDrawerHandoff,
	dropDrawerHandoff,
	withMailKeyHints,
	glassListWidth,
	shownListWidth,
	isColumnWidthChosen,
	saveColumnWidth,
	setColumnWidthChosen,
} = await bundleModules("kite-glass-list-", [
	["rowReadCounts, readMarkShare, readMarkLabel, readMarkSector", "src/components/messages/glass-row-utils.ts"],
	["countsLine, countedTotal", "src/components/messages/glass-list-header-utils.ts"],
	["emptyCopy", "src/components/messages/glass-list-states-utils.ts"],
	["holdDrawerHandoff, runDrawerHandoff, dropDrawerHandoff", "src/components/glass/drawer-handoff-utils.ts"],
	["withMailKeyHints", "src/components/shortcuts/mail-key-hints-utils.ts"],
	["glassListWidth, shownListWidth", "src/components/messages/glass-list-width-utils.ts"],
	["isColumnWidthChosen, saveColumnWidth, setColumnWidthChosen", "src/components/column-width-preferences.ts"],
]);

test("the read mark fills in eighths, and a partly read conversation never looks read or unread", () => {
	assert.equal(readMarkShare(0, 5), 0);
	assert.equal(readMarkShare(1, 1), 8);
	assert.equal(readMarkShare(5, 5), 8);
	assert.equal(readMarkShare(9, 5), 8);
	assert.equal(readMarkShare(1, 2), 4);
	assert.equal(readMarkShare(1, 3), 3);
	assert.equal(readMarkShare(1, 100), 1);
	assert.equal(readMarkShare(99, 100), 7);
});

test("the read mark is said in words", () => {
	assert.equal(readMarkLabel(0, 3), "Read.");
	assert.equal(readMarkLabel(3, 3), "Unread.");
	assert.equal(readMarkLabel(1, 1), "Unread.");
	assert.equal(readMarkLabel(2, 3), "2 of 3 unread.");
});

test("the sector takes the long way round past half", () => {
	assert.equal(readMarkSector(2), "M8 8V2A6 6 0 0 1 14.00 8.00Z");
	assert.equal(readMarkSector(6), "M8 8V2A6 6 0 1 1 2.00 8.00Z");
});

test("a conversation row counts its unread messages, a single row itself", () => {
	assert.deepEqual(rowReadCounts({ direction: "inbound", read: false }), { unread: 1, total: 1 });
	assert.deepEqual(rowReadCounts({ direction: "inbound", read: true }), { unread: 0, total: 1 });
	// Mail the viewer sent is never unread.
	assert.deepEqual(rowReadCounts({ direction: "outbound", read: false }), { unread: 0, total: 1 });
	assert.deepEqual(
		rowReadCounts({ direction: "inbound", read: true, threadMessageIds: ["a", "b"], threadCount: 4, threadUnread: 2 }),
		{ unread: 2, total: 4 },
	);
	assert.deepEqual(rowReadCounts({ direction: "inbound", read: false, threadMessageIds: ["a"], threadUnread: 3 }), {
		unread: 1,
		total: 1,
	});
});

test("the counts line names what a row is, the unread ones and when it was checked", () => {
	const base = { unit: "conversations", total: 20, unread: 6, loading: false, checkedAt: null };
	assert.equal(countsLine(base), "20 conversations, 6 unread.");
	assert.equal(countsLine({ ...base, unit: "messages", total: 1, unread: 0 }), "1 message.");
	assert.equal(countsLine({ ...base, loading: true }), "Checking for mail…");
	assert.match(
		countsLine({ ...base, checkedAt: Date.UTC(2026, 0, 2, 10, 5) }),
		/^20 conversations, 6 unread\. Checked .*05/,
	);
});

test("a conversation view counts conversations, not the folder's messages", () => {
	const counts = { grouped: true, filtered: false, total: 19, folderTotal: 21 };
	assert.equal(countedTotal(counts), 19);
	assert.equal(countedTotal({ ...counts, filtered: true }), 19);
	// One row per message: the folder's own count follows an action before the list is fetched again.
	assert.equal(countedTotal({ ...counts, grouped: false }), 21);
	assert.equal(countedTotal({ ...counts, grouped: false, filtered: true }), 19);
});

test("a search counts its matches in the folder it looked in", () => {
	const search = { unit: "conversations", total: 3, unread: 6, loading: false, checkedAt: 0, searchIn: "Inbox" };
	assert.equal(countsLine(search), "3 conversations in Inbox");
});

test("the glass list starts at the design's width until someone sets one", () => {
	// What the panes get beside the 260px rail and the gaps, in windows 1200, 1440, 1600 and 2560 pixels wide.
	assert.equal(glassListWidth(904), 360);
	assert.equal(glassListWidth(1144), 360);
	assert.equal(glassListWidth(1304), 512);
	assert.equal(glassListWidth(2264), 560);
	const unset = { glass: true, below: false, hinged: false, chosen: false, saved: 360, compact: false, roomWidth: 512 };
	assert.equal(shownListWidth(unset), 512);
	assert.equal(shownListWidth({ ...unset, compact: true }), 336);
	// A width someone set stands, the classic default's included; so do a list above the reader, a hinge and classic.
	for (const keeps of [{ chosen: true }, { glass: false }, { below: true }, { hinged: true }]) {
		assert.equal(shownListWidth({ ...unset, ...keeps }), 360);
		assert.equal(shownListWidth({ ...unset, compact: true, ...keeps }), 360);
	}
});

test("a size set by hand is told from one that was only written down", (t) => {
	const values = new Map();
	globalThis.window = {};
	globalThis.localStorage = {
		getItem: (key) => values.get(key) ?? null,
		setItem: (key, value) => values.set(key, String(value)),
		removeItem: (key) => values.delete(key),
	};
	t.after(() => {
		delete globalThis.window;
		delete globalThis.localStorage;
	});
	const chosen = (userId) => isColumnWidthChosen(userId, "sidebar", 260);
	assert.equal(chosen(null), false);
	// The default is written for everyone who signs in, so on its own it says nothing.
	saveColumnWidth("ann", "sidebar", 260);
	assert.equal(chosen("ann"), false);
	// Set by hand to exactly the default, it stands.
	setColumnWidthChosen("ann", "sidebar", true);
	assert.equal(chosen("ann"), true);
	assert.equal(chosen(null), true);
	// An account with no size of its own takes the device's, mark and all; one with its own goes by its own.
	assert.equal(chosen("ben"), true);
	saveColumnWidth("ben", "sidebar", 260);
	assert.equal(chosen("ben"), false);
	// One account taking its mark back leaves the device's and the other account's.
	setColumnWidthChosen("ben", "sidebar", true);
	setColumnWidthChosen("ben", "sidebar", false);
	assert.equal(chosen("ben"), false);
	assert.equal(values.get("kite-column-width-chosen:sidebar"), "true");
	assert.equal(values.has("kite-column-width-chosen:sidebar:ben"), false);
	assert.equal(chosen(null), true);
	assert.equal(chosen("ann"), true);
	// A size saved before the mark was kept counts when it is not the default.
	saveColumnWidth("cy", "sidebar", 300);
	assert.equal(chosen("cy"), true);
});

test("an empty list says why: the folder, a folder of one's own, or the search", () => {
	assert.equal(emptyCopy("inbox", false, false).title, "Inbox is clear");
	assert.equal(emptyCopy("spam", false, false).title, "No spam");
	assert.equal(emptyCopy("inbox", true, false).title, "This folder is empty");
	assert.equal(emptyCopy("trash", false, true).title, "No mail matches");
});

test("a waiting drawer action runs once, and never after it is dropped", () => {
	let runs = 0;
	holdDrawerHandoff(() => (runs += 1));
	runDrawerHandoff();
	runDrawerHandoff();
	assert.equal(runs, 1);
	holdDrawerHandoff(() => (runs += 1));
	dropDrawerHandoff();
	runDrawerHandoff();
	assert.equal(runs, 1);
});

test("the shortcut sheet lists the list's own keys in the glass design only", () => {
	const labels = (glass) => withMailKeyHints([], glass).map((hint) => hint.label);
	for (const label of ["Star or unstar email", "Mark as read", "Mark as unread"]) {
		assert.ok(labels(true).includes(label), label);
	}
	assert.ok(!labels(false).includes("Star or unstar email"));
});
