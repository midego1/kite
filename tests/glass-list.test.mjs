import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

const {
	rowReadCounts,
	readMarkShare,
	readMarkLabel,
	readMarkSector,
	countsLine,
	emptyCopy,
	holdDrawerHandoff,
	runDrawerHandoff,
	dropDrawerHandoff,
	withMailKeyHints,
	glassListWidth,
	shownListWidth,
} = await bundleModules("kite-glass-list-", [
	["rowReadCounts, readMarkShare, readMarkLabel, readMarkSector", "src/components/messages/glass-row-utils.ts"],
	["countsLine", "src/components/messages/glass-list-header-utils.ts"],
	["emptyCopy", "src/components/messages/glass-list-states-utils.ts"],
	["holdDrawerHandoff, runDrawerHandoff, dropDrawerHandoff", "src/components/glass/drawer-handoff-utils.ts"],
	["withMailKeyHints", "src/components/shortcuts/mail-key-hints-utils.ts"],
	["glassListWidth, shownListWidth", "src/components/messages/glass-list-width-utils.ts"],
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

test("a search counts its matches in the folder it looked in", () => {
	const search = { unit: "conversations", total: 3, unread: 6, loading: false, checkedAt: 0, searchIn: "Inbox" };
	assert.equal(countsLine(search), "3 conversations in Inbox");
});

test("the glass list widens to the design's share only where the reader keeps room for its tools", () => {
	assert.equal(glassListWidth(1024), 336);
	assert.equal(glassListWidth(1200), 360);
	assert.equal(glassListWidth(1440), 360);
	assert.equal(glassListWidth(1600), 516);
	assert.equal(glassListWidth(2560), 560);
	// A width someone chose, a list above the reader, a hinge and the classic design keep theirs.
	const chosen = { glass: true, below: false, hinged: false, saved: 500, classicDefault: 360 };
	assert.equal(shownListWidth(chosen), 500);
	for (const keeps of [{ glass: false }, { below: true }, { hinged: true }]) {
		assert.equal(shownListWidth({ ...chosen, saved: 360, ...keeps }), 360);
	}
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
