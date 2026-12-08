import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = makeBundleDirectory("kite-range-selection-test-");
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export * from "./src/components/messages/message-range-selection-utils.ts";
			import { getInboxUnreadChange } from "./src/lib/messages/thread-unread-utils.ts";
			// The Inbox count's change as one number, as the list moved it before the per-mailbox split.
			export const getInboxUnreadDelta = (rows, readValue, affectsInbox) =>
				getInboxUnreadChange(rows, readValue, affectsInbox)?.inboxUnreadDelta ?? 0;
		`,
		resolveDir: root,
		sourcefile: "message-range-selection-test-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	sourcemap: "inline",
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
});

const {
	expandSelectedThreadIds,
	getInboxUnreadDelta,
	hasUnreadSelected,
	isApplePlatform,
	openIdFromPath,
	planRowSelection,
	pruneSelection,
	replaceSelection,
	resolveSelectedRows,
	resolveSelectionAnchor,
	rowClickModifiers,
	withRowSnapshot,
} = await import(pathToFileURL(join(outDir, "entry.mjs")).href);
const ids = ["a", "b", "c", "d", "e"];

const range = (anchorId, targetId) =>
	planRowSelection({
		orderedIds: ids,
		selectedIds: [],
		anchorId,
		targetId,
		modifiers: { shift: true, toggle: false },
	}).selectedIds;

test("Shift-click selects from the anchor to the target in list order, either direction", () => {
	assert.deepEqual(range("b", "d"), ["b", "c", "d"]);
	assert.deepEqual(range("d", "b"), ["b", "c", "d"]);
	assert.deepEqual(range("c", "c"), ["c"]);
});

test("without an anchor on the page only the clicked row is used", () => {
	assert.deepEqual(range(null, "c"), ["c"]);
	assert.deepEqual(range("gone", "c"), ["c"]);
	assert.deepEqual(range("a", "gone"), []);
});

test("rows that left the list leave the selection, and an unchanged selection keeps its identity", async () => {
	const selected = [
		{ id: "a", read: true },
		{ id: "b", read: false },
	];
	assert.deepEqual(pruneSelection(selected, [{ id: "a" }]), [{ id: "a", read: true }]);
	assert.equal(pruneSelection(selected, [{ id: "a" }, { id: "b" }]), selected);
});

test("an offPage entry is never dropped, even once its row is gone from the loaded page entirely", () => {
	// "Select all in folder" marks every row it selected offPage, not just the ones past what was loaded: a
	// row that was on the page at selection time can still be pushed off it later by new mail or a move, and
	// a refresh of the page must not silently shrink a folder-wide selection back down to what it now holds.
	const selected = [
		{ id: "a", read: true, offPage: true },
		{ id: "b", read: false, offPage: true },
	];
	assert.deepEqual(pruneSelection(selected, []), selected);
	assert.deepEqual(pruneSelection(selected, [{ id: "a" }]), selected);
});

test("an offPage entry is still dropped once a non-offPage entry beside it leaves the page", () => {
	const selected = [
		{ id: "a", read: true, offPage: true },
		{ id: "b", read: false },
	];
	assert.deepEqual(pruneSelection(selected, []), [{ id: "a", read: true, offPage: true }]);
});

const click = (extra = {}) => ({ button: 0, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...extra });

test("Cmd toggles on Apple devices and Ctrl elsewhere; other clicks open the message", () => {
	assert.equal(isApplePlatform("MacIntel"), true);
	assert.equal(isApplePlatform("Linux x86_64"), false);
	assert.deepEqual(rowClickModifiers(click({ metaKey: true }), true), { shift: false, toggle: true });
	assert.deepEqual(rowClickModifiers(click({ ctrlKey: true }), false), { shift: false, toggle: true });
	assert.deepEqual(rowClickModifiers(click({ shiftKey: true }), false), { shift: true, toggle: false });
	assert.deepEqual(rowClickModifiers(click({ shiftKey: true, ctrlKey: true }), false), { shift: true, toggle: true });
	assert.equal(rowClickModifiers(click(), true), null);
	// Ctrl-click is the context click on a Mac and the Windows key is no toggle; Alt and other buttons are left alone.
	assert.equal(rowClickModifiers(click({ ctrlKey: true }), true), null);
	assert.equal(rowClickModifiers(click({ metaKey: true }), false), null);
	assert.equal(rowClickModifiers(click({ altKey: true, shiftKey: true }), false), null);
	assert.equal(rowClickModifiers(click({ button: 1, shiftKey: true }), false), null);
});

test("the anchor is the last anchor still listed, else the open message", () => {
	assert.equal(resolveSelectionAnchor(ids, "b", "d"), "b");
	assert.equal(resolveSelectionAnchor(ids, "gone", "d"), "d");
	assert.equal(resolveSelectionAnchor(ids, null, "d"), "d");
	assert.equal(resolveSelectionAnchor(ids, null, "gone"), null);
	assert.equal(resolveSelectionAnchor(ids, null, undefined), null);
});

const plan = (input) => planRowSelection({ orderedIds: ids, selectedIds: [], anchorId: null, openId: null, ...input });

test("Shift-click selects from the open message to the row, and again from the same anchor", () => {
	const shift = { shift: true, toggle: false };
	const first = plan({ openId: "a", targetId: "e", modifiers: shift });
	assert.deepEqual(first, { selectedIds: ["a", "b", "c", "d", "e"], anchorId: "a" });
	// Shrinking: the range replaces the selection and the anchor stays.
	const second = plan({
		openId: "a",
		anchorId: first.anchorId,
		selectedIds: first.selectedIds,
		targetId: "c",
		modifiers: shift,
	});
	assert.deepEqual(second, { selectedIds: ["a", "b", "c"], anchorId: "a" });
	// The other direction passes over the anchor.
	const third = plan({ anchorId: "c", targetId: "a", modifiers: shift, selectedIds: second.selectedIds });
	assert.deepEqual(third.selectedIds, ["a", "b", "c"]);
});

test("Shift-click without an anchor selects the row and makes it the anchor", () => {
	assert.deepEqual(plan({ targetId: "c", modifiers: { shift: true, toggle: false } }), {
		selectedIds: ["c"],
		anchorId: "c",
	});
});

test("Cmd+Shift-click adds the range to the selection", () => {
	const result = plan({
		anchorId: "c",
		selectedIds: ["a"],
		targetId: "e",
		modifiers: { shift: true, toggle: true },
	});
	assert.deepEqual(result.selectedIds, ["a", "c", "d", "e"]);
	assert.equal(result.anchorId, "c");
});

test("Cmd-click toggles a row and makes it the anchor", () => {
	const toggle = { shift: false, toggle: true };
	const added = plan({ selectedIds: ["a"], targetId: "c", modifiers: toggle });
	assert.deepEqual(added, { selectedIds: ["a", "c"], anchorId: "c" });
	const removed = plan({ selectedIds: ["a", "c"], targetId: "a", modifiers: toggle });
	assert.deepEqual(removed, { selectedIds: ["c"], anchorId: "a" });
});

test("Cmd-click with nothing selected first adds the open message", () => {
	const toggle = { shift: false, toggle: true };
	assert.deepEqual(plan({ openId: "b", targetId: "d", modifiers: toggle }).selectedIds, ["b", "d"]);
	// A selection that already exists is not joined by the open message.
	assert.deepEqual(plan({ openId: "b", selectedIds: ["a"], targetId: "d", modifiers: toggle }).selectedIds, ["a", "d"]);
	// An open message that is not a listed row is ignored.
	assert.deepEqual(plan({ openId: "gone", targetId: "d", modifiers: toggle }).selectedIds, ["d"]);
});

test("a row that is not loaded changes nothing", () => {
	const result = plan({
		selectedIds: ["a"],
		anchorId: "a",
		targetId: "gone",
		modifiers: { shift: true, toggle: false },
	});
	assert.deepEqual(result, { selectedIds: ["a"], anchorId: "a" });
});

test("a range crossing rows that are not loaded selects the loaded ones only", () => {
	const loaded = ["a", "b", "c"];
	const result = planRowSelection({
		orderedIds: loaded,
		selectedIds: [],
		anchorId: "a",
		targetId: "c",
		modifiers: { shift: true, toggle: false },
	});
	assert.deepEqual(result.selectedIds, ["a", "b", "c"]);
});

test("replaceSelection keeps rows already selected and swaps the rest", () => {
	const messages = ids.map((id) => ({ id, read: true, mailboxId: "m1" }));
	const current = [
		{ id: "a", read: false },
		{ id: "e", read: true },
	];
	const next = replaceSelection(current, messages, ["a", "b"]);
	assert.deepEqual(
		next.map((item) => item.id),
		["a", "b"],
	);
	assert.equal(next[0].read, false);
	assert.equal(next[1].mailboxId, "m1");
});

test("expandSelectedThreadIds prefers a loaded row's current thread ids over the selection's own snapshot", () => {
	// The row is still loaded, with its thread grown past what the selection snapshotted when it was checked
	// (a reply arriving, a filter widening what the thread's scope includes): the live row wins.
	const messages = [{ id: "root", threadMessageIds: ["root", "reply"] }];
	const selected = [{ id: "root", read: false, threadMessageIds: ["root"] }];
	assert.deepEqual(expandSelectedThreadIds(["root"], messages, selected), ["root", "reply"]);
});

test("expandSelectedThreadIds falls back to the selection's snapshot for a row this page never loaded", () => {
	// "Select all in folder" can select ids past the loaded page; only the selection itself knows their thread.
	const messages = [{ id: "other" }];
	const selected = [{ id: "off-page", read: false, threadMessageIds: ["off-page", "off-page-reply"] }];
	assert.deepEqual(expandSelectedThreadIds(["off-page"], messages, selected), ["off-page", "off-page-reply"]);
});

test("expandSelectedThreadIds falls back to the bare id when neither the row nor a snapshot has one", () => {
	assert.deepEqual(expandSelectedThreadIds(["solo"], [], []), ["solo"]);
	const messages = [{ id: "solo" }];
	assert.deepEqual(expandSelectedThreadIds(["solo"], messages, []), ["solo"]);
});

test("resolveSelectedRows prefers the loaded row, and falls back to the selection's snapshot past the loaded page", () => {
	const messages = [{ id: "loaded", direction: "inbound", read: false }];
	const selected = [
		{ id: "loaded", direction: "inbound", read: true },
		{ id: "off-page", direction: "inbound", read: false },
	];
	// "loaded" comes back as the fresh row, not the (now stale) snapshot; "off-page" has only the snapshot,
	// and "missing" (selected nowhere, loaded nowhere) is left out rather than invented.
	assert.deepEqual(resolveSelectedRows(["loaded", "off-page", "missing"], messages, selected), [
		messages[0],
		selected[1],
	]);
});

test("marking a folder-wide selection read moves the sidebar Inbox count by an off-page row too", () => {
	// Only "on-page" is still loaded; "off-page" is a row "Select all in folder" reached past it, known only
	// through the selection's own snapshot (`toSelectedMessage`), unread like "on-page".
	const messages = [{ id: "on-page", direction: "inbound", read: false }];
	const selected = [
		{ id: "on-page", direction: "inbound", read: false },
		{ id: "off-page", direction: "inbound", read: false },
	];
	const rows = resolveSelectedRows(["on-page", "off-page"], messages, selected);
	assert.equal(getInboxUnreadDelta(rows, true, true), -2);
});

test("the open message or draft is read from its route", () => {
	assert.equal(openIdFromPath("/inbox/msg_1", "/inbox"), "msg_1");
	assert.equal(openIdFromPath("/drafts/msg_2/", "/drafts"), "msg_2");
	assert.equal(openIdFromPath("/drafts", "/drafts"), undefined);
	assert.equal(openIdFromPath("/sent/msg_3", "/inbox"), undefined);
});

test("what the toolbar offers follows the loaded row, not the snapshot taken when it was checked", () => {
	const snapshot = (read) => [{ id: "a", read, direction: "inbound" }];
	// Opened or refreshed after it was checked.
	assert.equal(hasUnreadSelected([{ id: "a", direction: "inbound", read: true }], snapshot(false)), false);
	assert.equal(hasUnreadSelected([{ id: "a", direction: "inbound", read: false }], snapshot(true)), true);
	// A conversation is unread while any of its messages is.
	assert.equal(
		hasUnreadSelected([{ id: "a", direction: "inbound", read: true, threadUnread: 1 }], snapshot(true)),
		true,
	);
	// Past the loaded page only the snapshot is left.
	assert.equal(hasUnreadSelected([], snapshot(false)), true);
	assert.equal(hasUnreadSelected([], snapshot(true)), false);
});

test("a checked row's snapshot is taken again, so it still holds once the row leaves the page", () => {
	const selected = [
		{ id: "a", read: false, direction: "inbound", offPage: true },
		{ id: "b", read: false, direction: "inbound" },
	];
	const next = withRowSnapshot(selected, { id: "a", read: true, direction: "inbound" });
	assert.deepEqual(next, [{ id: "a", read: true, direction: "inbound", offPage: true }, selected[1]]);
	assert.equal(hasUnreadSelected([], [next[0]]), false);
	// A conversation with another message still unread stays unread.
	const conversation = { id: "b", read: true, direction: "inbound", threadMessageIds: ["b", "c"], threadUnread: 1 };
	assert.equal(withRowSnapshot(selected, conversation)[1].read, false);
	assert.equal(withRowSnapshot(selected, { id: "z", read: true, direction: "inbound" }), selected);
});
