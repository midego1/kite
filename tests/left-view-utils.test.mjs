import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

// Which messages left which list after an action, so the open reader closes only when its message is gone from it.

const outDir = makeBundleDirectory("kite-left-view-");
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({
	entryPoints: {
		leftView: fileURLToPath(import.meta.resolve("../src/components/messages/left-view-utils.ts")),
		readerAdvance: fileURLToPath(import.meta.resolve("../src/components/messages/reader-advance.ts")),
	},
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	platform: "node",
	format: "esm",
	logLevel: "silent",
});
const { bulkActionLeftView, leavesList, neighbourAfterLeaving, readerAdvanceTargetOf } = await import(
	pathToFileURL(join(outDir, "leftView.mjs")).href
);
const { publishListedMessages, publishReaderAdvance, readerAdvanceTarget } = await import(
	pathToFileURL(join(outDir, "readerAdvance.mjs")).href
);

test("moves and Delete leave; read state and restore do not", () => {
	for (const action of ["archive", "trash", "spam", "phishing", "inbox", "folder"])
		assert.deepEqual(bulkActionLeftView(action, ["a"]), { kind: "move", ids: ["a"] }, action);
	assert.deepEqual(bulkActionLeftView("delete", ["a"]), { kind: "delete", ids: ["a"] });
	for (const action of ["read", "unread", "restore"]) assert.equal(bulkActionLeftView(action, ["a"]), null, action);
});

test("the server's moved list wins over the ids asked for, even when there is no undo", () => {
	assert.deepEqual(bulkActionLeftView("trash", ["failed"], { moved: ["failed"] }), { kind: "move", ids: ["failed"] });
	assert.deepEqual(bulkActionLeftView("archive", ["queued", "other"], { moved: ["other"] }).ids, ["other"]);
	assert.equal(bulkActionLeftView("spam", ["sent"], { moved: [] }), null);
	assert.deepEqual(bulkActionLeftView("folder", ["a", "a"], null).ids, ["a"]);
});

test("Starred keeps moved mail, snoozing leaves only the Inbox, waking leaves only Snoozed, Delete leaves all", () => {
	assert.equal(leavesList("move", "inbox"), true);
	assert.equal(leavesList("move", "inbox", "folder-1"), true);
	assert.equal(leavesList("move", "starred"), false);
	assert.equal(leavesList("delete", "starred"), true);
	assert.equal(leavesList("snooze", "inbox"), true);
	assert.equal(leavesList("snooze", "inbox", "folder-1"), false);
	assert.equal(leavesList("snooze", "snoozed"), false);
	assert.equal(leavesList("snooze", "starred"), false);
	assert.equal(leavesList("unsnooze", "snoozed"), true);
	assert.equal(leavesList("unsnooze", "inbox"), false);
});

test("the focus goes to the next remaining row, else the previous one", () => {
	assert.equal(neighbourAfterLeaving(["a", "b", "c"], "b", ["b"]), "c");
	assert.equal(neighbourAfterLeaving(["a", "b", "c"], "b", ["b", "c"]), "a");
	assert.equal(neighbourAfterLeaving(["a", "b", "c"], "c", ["c"]), "b");
	assert.equal(neighbourAfterLeaving(["b"], "b", ["b"]), null);
	assert.equal(neighbourAfterLeaving(["a"], "x", ["x"]), null);
});

test("an older message of a conversation finds its place by the row that stands for it", () => {
	const rows = { a: ["a"], b: ["b", "b-older", "b-oldest"], c: ["c"] };
	const idsOfRow = (rowId) => rows[rowId];
	assert.equal(neighbourAfterLeaving(["a", "b", "c"], "b-older", ["b-older"], idsOfRow), "c");
	assert.equal(neighbourAfterLeaving(["a", "b", "c"], "b-oldest", ["b", "b-older", "b-oldest"], idsOfRow), "c");
	assert.equal(neighbourAfterLeaving(["a", "b"], "b-older", ["b-older"], idsOfRow), "a");
	// Without the rows' ids it is not found, which is what sent the focus to the list.
	assert.equal(neighbourAfterLeaving(["a", "b", "c"], "b-older", ["b-older"]), null);
});

test("the reader goes on to the message Older opens, else the one Newer opens, else it closes", () => {
	assert.equal(readerAdvanceTargetOf({ previousId: "newer", nextId: "older" }), "older");
	assert.equal(readerAdvanceTargetOf({ previousId: "newer", nextId: null }), "newer");
	assert.equal(readerAdvanceTargetOf({ previousId: null, nextId: null }), null);
	assert.equal(readerAdvanceTargetOf(null), null);
});

test("only the open message's own published neighbours lead anywhere, and only while they are published", () => {
	const withdrawList = publishListedMessages(() => true);
	assert.equal(readerAdvanceTarget("a"), null);
	const withdrawA = publishReaderAdvance("a", { previousId: "z", nextId: "b" });
	assert.equal(readerAdvanceTarget("a"), "b");
	// Another message's neighbours (a stale answer, or j pressed meanwhile) never move the reader.
	assert.equal(readerAdvanceTarget("b"), null);
	const withdrawB = publishReaderAdvance("b", { previousId: "a", nextId: null });
	assert.equal(readerAdvanceTarget("a"), null);
	assert.equal(readerAdvanceTarget("b"), "a");
	// Withdrawing an entry that was replaced leaves the newer one alone.
	withdrawA();
	assert.equal(readerAdvanceTarget("b"), "a");
	withdrawB();
	assert.equal(readerAdvanceTarget("b"), null);
	withdrawList();
});

test("a neighbour the list does not show (a search, Unread only) closes the reader instead", () => {
	const withdraw = publishReaderAdvance("a", { previousId: null, nextId: "hidden" });
	// No list on screen: nothing to go on to.
	assert.equal(readerAdvanceTarget("a"), null);
	const withdrawList = publishListedMessages((id) => id === "shown");
	assert.equal(readerAdvanceTarget("a"), null);
	publishReaderAdvance("a", { previousId: null, nextId: "shown" });
	assert.equal(readerAdvanceTarget("a"), "shown");
	withdrawList();
	assert.equal(readerAdvanceTarget("a"), null);
	withdraw();
});

test("Side by side goes on within the open message's lane, not to the folder's neighbour", () => {
	const withdraw = publishReaderAdvance("a", { previousId: null, nextId: "other-mailbox" });
	const withdrawLanes = publishListedMessages(
		(id) => id === "other-mailbox" || id === "below",
		(openId) => (openId === "a" ? "below" : null),
	);
	assert.equal(readerAdvanceTarget("a"), "below");
	// Still only while the open message's neighbours are published (j or k waiting withdraws them).
	assert.equal(readerAdvanceTarget("b"), null);
	withdrawLanes();
	withdraw();
	assert.equal(readerAdvanceTarget("a"), null);
});
