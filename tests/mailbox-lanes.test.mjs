import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

// Inbox PR 9, Side by side: the lane heads, "Load more", Left and Right between lanes, and the counts request that the
// rail and the lane heads share.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = makeBundleDirectory("kite-mailbox-lanes-test-");
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export * from "./src/components/messages/mailbox-lanes-utils.ts";
			export { LANE_KEYS, GLASS_LIST_KEYS, laneShortcuts } from "./src/components/messages/message-list-keyboard-utils.ts";
			export { withMailKeyHints } from "./src/components/shortcuts/mail-key-hints-utils.ts";
			export { fetchMessageCounts, wantCountsBreakdown, clearMessageClientState } from "./src/hooks/utils.ts";
		`,
		resolveDir: root,
		sourcefile: "mailbox-lanes-test-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	packages: "external",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
});
const m = await import(pathToFileURL(join(directory, "entry.mjs")).href);

test("a lane head says one count: unread or all read, and drafts or sent in those folders", () => {
	assert.equal(m.laneHeadCount("inbox", { total: 9, unread: 4 }), "4 unread");
	assert.equal(m.laneHeadCount("inbox", { total: 9, unread: 0 }), "All read");
	assert.equal(m.laneHeadCount("archived", { total: 0, unread: 0 }), "All read");
	assert.equal(m.laneHeadCount("drafts", { total: 1, unread: 0 }), "1 draft");
	assert.equal(m.laneHeadCount("drafts", { total: 3, unread: 0 }), "3 drafts");
	assert.equal(m.laneHeadCount("sent", { total: 12, unread: 0 }), "12 sent");
	assert.equal(m.laneHeadCount("inbox", null), null, "nothing before the counts arrive, never a wrong All read");
});

test("Load more asks for a page more, up to the most one lane lists", () => {
	assert.equal(m.nextLaneLimit(m.LANE_PAGE), 2 * m.LANE_PAGE);
	assert.equal(m.nextLaneLimit(m.LANE_MAX - 5), m.LANE_MAX);
	assert.equal(m.laneHasMore(25, 40, 25), true);
	assert.equal(m.laneHasMore(25, 25, 25), false, "everything is listed");
	assert.equal(m.laneHasMore(10, 40, 25), false, "a refresh still on its way");
	assert.equal(m.laneHasMore(m.LANE_MAX, 400, m.LANE_MAX), false, "the list view has the rest");
});

test("Left and Right step between lanes, skip empty ones and stop at the ends", () => {
	assert.equal(m.adjacentLaneIndex([3, 2, 4], 0, 1), 1);
	assert.equal(m.adjacentLaneIndex([3, 0, 4], 0, 1), 2, "an empty lane has no row to focus");
	assert.equal(m.adjacentLaneIndex([3, 0, 0], 0, 1), 0);
	assert.equal(m.adjacentLaneIndex([3, 2, 4], 0, -1), 0);
	assert.equal(m.adjacentLaneIndex([3, 2, 4], 2, -1), 1);
	assert.equal(m.adjacentLaneIndex([3, 0, null], 0, 1), 2, "a lane not loaded yet is shown, not skipped");
	assert.equal(m.adjacentLaneIndex([null, 0, 3], 2, -1), 0);
	assert.equal(m.laneRowFor(1, 4), 1, "the same position");
	assert.equal(m.laneRowFor(6, 4), 3, "else the last row");
	assert.equal(m.laneRowFor(-1, 4), 0);
	assert.deepEqual(
		m.LANE_KEYS.map((key) => key.key),
		["ArrowLeft", "ArrowRight"],
	);
});

test("the shortcuts sheet lists v and the lane keys in the glass design only", () => {
	const keys = (glass) => m.withMailKeyHints([], glass).map((hint) => hint.key);
	for (const key of ["v", "ArrowLeft", "ArrowRight"]) {
		assert.ok(keys(true).includes(key), key);
		assert.ok(!keys(false).includes(key), key);
	}
	assert.ok(m.GLASS_LIST_KEYS.some((key) => key.key === "v" && key.unshifted));
});

test("a mirrored interface shows the lane arrows the way they move", () => {
	const lanes = (rtl) =>
		Object.fromEntries(
			m
				.withMailKeyHints([], true, rtl)
				.filter((hint) => hint.label.includes("mailbox, side by side"))
				.map((hint) => [hint.label, hint.key]),
		);
	assert.deepEqual(lanes(false), {
		"Previous mailbox, side by side": "ArrowLeft",
		"Next mailbox, side by side": "ArrowRight",
	});
	assert.deepEqual(lanes(true), {
		"Previous mailbox, side by side": "ArrowRight",
		"Next mailbox, side by side": "ArrowLeft",
	});
	// The bindings themselves stay logical: the lanes read them through `logicalArrowKey`.
	assert.deepEqual(
		m.LANE_KEYS.map((key) => key.key),
		["ArrowLeft", "ArrowRight"],
	);
});

async function withFetch(t, respond) {
	m.clearMessageClientState();
	const urls = [];
	t.mock.method(globalThis, "fetch", async (url) => {
		urls.push(String(url));
		return Response.json({ counts: respond(String(url)) });
	});
	return urls;
}

test("hooks on one scope share one counts request that carries every breakdown they want", async (t) => {
	const urls = await withFetch(t, () => ({ folders: {}, customFolders: {}, mailboxes: [] }));
	const stopInbox = m.wantCountsBreakdown(null, "inbox");
	const stopSent = m.wantCountsBreakdown(null, "sent");
	await Promise.all([m.fetchMessageCounts(null), m.fetchMessageCounts(null)]);
	assert.deepEqual(urls, ["/api/messages/counts?breakdown=inbox%2Csent"]);
	await m.fetchMessageCounts(null);
	assert.equal(urls.length, 1, "the cached answer covers a caller that wants nothing");
	stopSent();
	await m.fetchMessageCounts(null);
	assert.equal(urls.length, 1, "and one that wants less");
	const stopDrafts = m.wantCountsBreakdown(null, "drafts");
	await m.fetchMessageCounts(null);
	assert.deepEqual(urls.at(-1), "/api/messages/counts?breakdown=drafts%2Cinbox", "a folder it lacks asks again");
	stopDrafts();
	stopInbox();
	await m.fetchMessageCounts("a", true);
	assert.equal(urls.at(-1), "/api/messages/counts?mailboxId=a", "nothing wanted, no breakdown asked for");
});

test("an older, smaller answer never replaces a newer one in the cache", async (t) => {
	m.clearMessageClientState();
	const pending = [];
	t.mock.method(
		globalThis,
		"fetch",
		(url) =>
			new Promise((resolve) =>
				pending.push({ url: String(url), resolve: (counts) => resolve(Response.json({ counts })) }),
			),
	);
	const first = m.fetchMessageCounts(null);
	const stop = m.wantCountsBreakdown(null, "sent");
	const second = m.fetchMessageCounts(null);
	assert.equal(pending.length, 2);
	pending[1].resolve({ tag: "new" });
	await second;
	pending[0].resolve({ tag: "old" });
	await first;
	assert.deepEqual(await m.fetchMessageCounts(null), { tag: "new" });
	stop();
});

test("after a move from the reader, auto-advance stays in the open message's own lane", () => {
	const row = (id, threadMessageIds) => ({ id, threadMessageIds });
	const lanes = [[row("a1"), row("a2"), row("a3")], [row("b1", ["b1", "b1-older"]), row("b2")], [row("c1")], []];
	// The row below, else the one above.
	assert.equal(m.laneNeighbour(lanes, "a1"), "a2");
	assert.equal(m.laneNeighbour(lanes, "a2"), "a3");
	assert.equal(m.laneNeighbour(lanes, "a3"), "a2");
	// A conversation row is found by any of its messages, and its own other messages are never the neighbour.
	assert.equal(m.laneNeighbour(lanes, "b1-older"), "b2");
	assert.equal(m.laneNeighbour(lanes, "b2"), "b1");
	// Alone in its lane, or in no loaded lane: the reader closes rather than jumping to another mailbox.
	assert.equal(m.laneNeighbour(lanes, "c1"), null);
	assert.equal(m.laneNeighbour(lanes, "elsewhere"), null);
	assert.equal(m.laneNeighbour([], "a1"), null);
	// An iterator, as the component passes the values of its map.
	assert.equal(m.laneNeighbour(new Map([["a", lanes[0]]]).values(), "a1"), "a2");
});
