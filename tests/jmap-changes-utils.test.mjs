import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

// The pure rules of the mail change log (src/lib/jmap/changes-utils.ts); tests/jmap-mail-changes.test.mjs runs them
// against the real triggers and JMAP methods.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundleDirectory = makeBundleDirectory("kite-jmap-changes-utils-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));
await build({
	entryPoints: [join(root, "src/lib/jmap/changes-utils.ts")],
	outfile: join(bundleDirectory, "entry.mjs"),
	bundle: true,
	sourcemap: "inline",
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
});
const utils = await import(pathToFileURL(join(bundleDirectory, "entry.mjs")).href);

const EPOCH = "0123456789abcdef";

/** The MAC `signMailState` appends, worked out here, so a body the log would never write can carry a valid one. */
async function macOf(key, body) {
	const encoder = new TextEncoder();
	const hmac = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, [
		"sign",
	]);
	const mac = new Uint8Array(await crypto.subtle.sign("HMAC", hmac, encoder.encode(`kite-mail-state:${body}`)));
	return Array.from(mac.slice(0, 12), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

test("states round-trip, and anything this log did not write is not a state, even with a valid MAC", async () => {
	const state = { epoch: EPOCH, seq: 42, fingerprint: "a1b2c3d4e5f6" };
	const signed = await utils.signMailState("key", state);
	assert.equal(signed, `${EPOCH}-42-a1b2c3d4e5f6-${await macOf("key", `${EPOCH}-42-a1b2c3d4e5f6`)}`);
	assert.deepEqual(await utils.verifyMailState("key", signed), state);
	const zero = `${EPOCH}-0-a1b2c3d4e5f6`;
	assert.equal((await utils.verifyMailState("key", `${zero}-${await macOf("key", zero)}`)).seq, 0);
	for (const body of [
		"[]",
		`${EPOCH}-042-a1b2c3d4e5f6`,
		`${EPOCH}--1-a1b2c3d4e5f6`,
		`${EPOCH}-1-A1B2C3D4E5F6`,
		`${EPOCH}-1-a1b2c3`,
		`${EPOCH.slice(1)}-1-a1b2c3d4e5f6`,
		`${EPOCH}-99999999999999999-a1b2c3d4e5f6`,
	])
		assert.equal(await utils.verifyMailState("key", `${body}-${await macOf("key", body)}`), null, body);
});

test("a signed state verifies with its key only, and any change to it is refused", async () => {
	const state = { epoch: EPOCH, seq: 42, fingerprint: "a1b2c3d4e5f6" };
	const signed = await utils.signMailState("key-one", state);
	assert.match(signed, new RegExp(`^${EPOCH}-42-a1b2c3d4e5f6-[0-9a-f]{24}$`));
	assert.equal(await utils.signMailState("key-one", state), signed, "the same state signs the same");
	assert.deepEqual(await utils.verifyMailState("key-one", signed), state);
	assert.equal(await utils.verifyMailState("key-two", signed), null);
	const mac = signed.slice(signed.lastIndexOf("-") + 1);
	const flipped = signed.slice(0, -1) + (signed.endsWith("0") ? "1" : "0");
	for (const value of [
		null,
		42,
		`${EPOCH}-42-a1b2c3d4e5f6`,
		flipped,
		`${EPOCH}-41-a1b2c3d4e5f6-${mac}`,
		`${signed}0`,
		`-${mac}`,
		`[]-${mac}`,
	])
		assert.equal(await utils.verifyMailState("key-one", value), null, String(value));
});

test("a set method's newState moves past its own rows and other users' private rows, and stops at anything else", () => {
	const row = (seq, type, objectId, privateTo = null) => ({ seq, type, objectId, privateTo });
	const own = new Set(["email:m-1", "folder:f-1"]);
	const writes = [
		[7, 8],
		[9, 11],
	];
	assert.equal(utils.ownWritesEnd([], own, writes, "u-1", 7), 7, "nothing written: the old state");
	assert.equal(
		utils.ownWritesEnd(
			[row(8, "email", "m-1"), row(9, "email", "d-2", "u-2"), row(10, "folder", "f-1"), row(11, "email", "m-1")],
			own,
			writes,
			"u-1",
			7,
		),
		11,
	);
	assert.equal(
		utils.ownWritesEnd(
			[row(8, "email", "m-1"), row(9, "email", "m-9"), row(10, "email", "m-1")],
			own,
			writes,
			"u-1",
			7,
		),
		8,
		"a delivery among the writes",
	);
	assert.equal(
		utils.ownWritesEnd(
			[row(8, "email", "m-1"), row(9, "email", "m-1"), row(10, "email", "m-1")],
			own,
			[[7, 8]],
			"u-1",
			7,
		),
		8,
		"another actor's change to the same email, outside the ranges the writes produced",
	);
	assert.equal(
		utils.ownWritesEnd([row(8, "email", "m-1")], own, [], "u-1", 7),
		7,
		"a row of its own object that no tracked write produced",
	);
	assert.equal(
		utils.ownWritesEnd([row(8, "email", "d-3", "u-1")], own, writes, "u-1", 7),
		7,
		"the viewer's own draft counts",
	);
	assert.equal(
		utils.ownWritesEnd([row(8, "mailbox", "m-1")], own, writes, "u-1", 7),
		7,
		"the type is part of the name",
	);
	assert.equal(
		utils.ownWritesEnd([row(9, "mailbox", "mbx-1", "u-2"), row(10, "email", "m-1")], own, writes, "u-1", 8),
		10,
		"another user's mailbox colour is never read by this account",
	);
});

test("maxChanges: absent is the default, capped above, anything but a positive integer refused", () => {
	assert.equal(utils.maxChangesArgument(undefined), 500);
	assert.equal(utils.maxChangesArgument(null), 500);
	assert.equal(utils.maxChangesArgument(7), 7);
	assert.equal(utils.maxChangesArgument(10 ** 9), 2000);
	for (const value of [0, -1, 1.5, "5", Number.NaN, 2 ** 60]) assert.equal(utils.maxChangesArgument(value), null);
});

test("fingerprints and identity digests depend on the set, not its order, and fingerprints on the user", async () => {
	const a = await utils.mailboxFingerprint("u1", ["b", "a", "a"]);
	assert.match(a, /^[0-9a-f]{12}$/);
	assert.equal(a, await utils.mailboxFingerprint("u1", ["a", "b"]));
	assert.notEqual(a, await utils.mailboxFingerprint("u1", ["a"]));
	assert.notEqual(a, await utils.mailboxFingerprint("u2", ["a", "b"]), "another user's state is not this one's");
	const one = { id: "x", name: "X" };
	const two = { id: "y", name: "Y" };
	assert.equal(await utils.identityDigest([one, two]), await utils.identityDigest([two, one]));
	assert.match(await utils.identityDigest([]), /^i-[0-9a-f]{16}$/);
	assert.notEqual(await utils.identityDigest([one]), await utils.identityDigest([{ ...one, name: "Z" }]));
});

test("the head counts pruned rows, and a state continues only when nothing after it was pruned", () => {
	const heads = [
		{ mailboxId: "a", head: 10, floor: 4 },
		{ mailboxId: "b", head: null, floor: 12 },
		{ mailboxId: "c", head: null, floor: null },
	];
	assert.equal(utils.headSeq(heads), 12);
	assert.equal(utils.headSeq([]), 0);
	const since = (seq, epoch = EPOCH) => ({ epoch, seq, fingerprint: "a1b2c3d4e5f6" });
	assert.equal(utils.canContinue(since(12), EPOCH, heads), true);
	assert.equal(utils.canContinue(since(11), EPOCH, heads), false, "b lost a row after it");
	assert.equal(utils.canContinue(since(13), EPOCH, heads), false, "ahead of the log");
	assert.equal(utils.canContinue(since(12, "f".repeat(16)), EPOCH, heads), false, "another epoch");
});

test("a window ends at the earliest mailbox cut, and a page at its limit", () => {
	assert.equal(utils.windowEnd([null, null], 50), 50);
	assert.equal(utils.windowEnd([30, null, 20], 50), 20);
	const rows = [{ seq: 3 }, { seq: 5 }, { seq: 9 }];
	assert.deepEqual(utils.planPage(rows, 2, 20, 30), { rows: [{ seq: 3 }, { seq: 5 }], seq: 5, hasMore: true });
	assert.deepEqual(utils.planPage(rows, 3, 20, 30), { rows, seq: 20, hasMore: true });
	assert.deepEqual(utils.planPage(rows, 3, 30, 30), { rows, seq: 30, hasMore: false });
});

test("changes fold: created then destroyed vanishes, destroyed then created is updated", () => {
	const lists = utils.coalesceChanges([
		{ id: "new", change: "created" },
		{ id: "new", change: "updated" },
		{ id: "brief", change: "created" },
		{ id: "brief", change: "destroyed" },
		{ id: "old", change: "updated" },
		{ id: "old", change: "destroyed" },
		{ id: "back", change: "destroyed" },
		{ id: "back", change: "created" },
		{ id: "plain", change: "updated" },
		{ id: "plain", change: "updated" },
	]);
	assert.deepEqual(lists, { created: ["new"], updated: ["back", "plain"], destroyed: ["old"] });
	const settled = utils.settleEmails(
		{ created: ["seen", "held"], updated: ["kept", "moved"], destroyed: ["gone"] },
		new Set(["seen", "kept"]),
	);
	assert.deepEqual(settled, { created: ["seen"], updated: ["kept"], destroyed: ["gone", "moved"] });
});

test("threads: where each message was at the start and end of the page decides created, updated or destroyed", () => {
	const rows = [
		{ objectId: "r1", threadId: "old", change: "updated" },
		{ objectId: "n1", threadId: "new", change: "created" },
		// A move writes both places: m1 left "from" (its only message) and entered "to".
		{ objectId: "m1", threadId: "from", change: "destroyed" },
		{ objectId: "m1", threadId: "to", change: "created" },
		{ objectId: "g1", threadId: "gone", change: "destroyed" },
		{ objectId: "s1", threadId: null, change: "created" },
		{ objectId: "t1", threadId: "brief", change: "created" },
		{ objectId: "t1", threadId: "brief", change: "destroyed" },
		// A reply arrives and the thread's first message is deleted: the thread was there all along.
		{ objectId: "b1", threadId: "kept", change: "created" },
		{ objectId: "a1", threadId: "kept", change: "destroyed" },
	];
	const members = new Map([
		["old", ["r1", "r0"]],
		["new", ["n1"]],
		["to", ["m1"]],
		["s1", ["s1"]],
		["kept", ["b1"]],
	]);
	assert.deepEqual(utils.settleThreads(rows, members), {
		created: ["new", "to", "s1"],
		updated: ["old", "kept"],
		destroyed: ["from", "gone"],
	});
	// A move into a thread that already held a message is an update of it.
	assert.deepEqual(
		utils.settleThreads(
			[
				{ objectId: "m1", threadId: "a", change: "destroyed" },
				{ objectId: "m1", threadId: "b", change: "created" },
			],
			new Map([["b", ["m1", "m2"]]]),
		),
		{ created: [], updated: ["b"], destroyed: ["a"] },
	);
});

test("threads: pages read one by one agree, using the rows each thread has after the page", () => {
	// B and C are created in thread T, then B is deleted; read one row at a time.
	const members = new Map([["T", ["C"]]]);
	const page1 = utils.settleThreads(
		[{ objectId: "B", threadId: "T", change: "created" }],
		members,
		new Map([
			[
				"T",
				new Map([
					["C", "created"],
					["B", "destroyed"],
				]),
			],
		]),
	);
	// B, created on page 1, leaves only on page 3: after page 2 it is still there.
	const page2 = utils.settleThreads(
		[{ objectId: "C", threadId: "T", change: "created" }],
		members,
		new Map([["T", new Map([["B", "destroyed"]])]]),
	);
	const page3 = utils.settleThreads([{ objectId: "B", threadId: "T", change: "destroyed" }], members);
	assert.deepEqual(
		[page1, page2, page3],
		[
			{ created: ["T"], updated: [], destroyed: [] },
			{ created: [], updated: ["T"], destroyed: [] },
			{ created: [], updated: ["T"], destroyed: [] },
		],
	);
	// A member that entered the thread only after the page was not in it yet.
	assert.deepEqual(
		utils.settleThreads(
			[{ objectId: "X", threadId: "T", change: "destroyed" }],
			new Map([["T", ["Y"]]]),
			new Map([["T", new Map([["Y", "created"]])]]),
		),
		{ created: [], updated: [], destroyed: ["T"] },
	);
});

const fixed = (mailboxId) => [mailboxId, `${mailboxId}~inbox`];
const touched = (mailboxId, firstSeq, folderIds = [], created = false) => ({
	mailboxId,
	firstSeq,
	created,
	fixedIds: fixed(mailboxId),
	folderIds,
});

test("Mailbox/changes: counts only, folders created, renamed and removed, and a new mailbox", () => {
	const counts = utils.planMailboxChanges([touched("a", 3, ["a~f~1"])], [], 100, 9);
	assert.deepEqual(counts, {
		ok: true,
		lists: { created: [], updated: ["a", "a~inbox", "a~f~1"], destroyed: [] },
		countsOnly: true,
		seq: 9,
		hasMore: false,
	});
	const structural = [
		{ seq: 4, mailboxId: "a", type: "folder", change: "created", id: "a~f~2" },
		{ seq: 5, mailboxId: "a", type: "folder", change: "updated", id: "a~f~1" },
		{ seq: 6, mailboxId: "a", type: "folder", change: "destroyed", id: "a~f~3" },
		{ seq: 7, mailboxId: "b", type: "mailbox", change: "created", id: "b" },
		{ seq: 8, mailboxId: "b", type: "folder", change: "created", id: "b~f~1" },
	];
	const plan = utils.planMailboxChanges(
		[touched("a", 3, ["a~f~1", "a~f~2"]), touched("b", 7, ["b~f~1"], true)],
		structural,
		100,
		9,
	);
	assert.equal(plan.ok, true);
	assert.deepEqual(plan.lists, {
		created: ["a~f~2", "b", "b~inbox", "b~f~1"],
		updated: ["a", "a~inbox", "a~f~1"],
		destroyed: ["a~f~3"],
	});
	assert.equal(plan.countsOnly, false, "a rename is more than counts");
	const access = utils.planMailboxChanges(
		[touched("a", 3)],
		[{ seq: 4, mailboxId: "a", type: "access", change: "updated", id: "member" }],
		100,
		9,
	);
	assert.equal(access.countsOnly, false);
});

test("Mailbox/changes: nothing touched is an empty page, and a new mailbox reports the others in full", () => {
	assert.deepEqual(utils.planMailboxChanges([], [], 5, 9), {
		ok: true,
		lists: { created: [], updated: [], destroyed: [] },
		countsOnly: true,
		seq: 9,
		hasMore: false,
	});
	const shifted = [
		{ mailboxId: "a", ids: ["a", "a~inbox"] },
		{ mailboxId: "c", ids: ["c", "c~inbox", "c~f~1"] },
	];
	const plan = utils.planMailboxChanges([touched("a", 3), touched("b", 4, [], true)], [], 100, 9, shifted);
	assert.deepEqual(plan.lists, {
		created: ["b", "b~inbox"],
		updated: ["a", "a~inbox", "c", "c~inbox", "c~f~1"],
		destroyed: [],
	});
	assert.equal(plan.countsOnly, false, "sortOrder moved");
	const before = utils.planMailboxChanges([touched("a", 3), touched("b", 6, [], true)], [], 2, 9, shifted);
	assert.deepEqual([before.lists.updated, before.seq, before.hasMore], [["a", "a~inbox"], 5, true]);
});

test("Mailbox/changes pages before the first mailbox that does not fit, and refuses when none does", () => {
	const mailboxes = [touched("a", 3, ["a~f~1"]), touched("b", 6, ["b~f~1"])];
	const structural = [
		{ seq: 7, mailboxId: "a", type: "folder", change: "created", id: "a~f~1" },
		{ seq: 8, mailboxId: "a", type: "folder", change: "destroyed", id: "a~f~9" },
	];
	const first = utils.planMailboxChanges(mailboxes, structural, 3, 9);
	assert.deepEqual(first, {
		ok: true,
		lists: { created: [], updated: ["a", "a~inbox"], destroyed: [] },
		countsOnly: true,
		seq: 5,
		hasMore: true,
	});
	assert.deepEqual(utils.planMailboxChanges(mailboxes, structural, 1, 9), { ok: false });
	const rest = utils.planMailboxChanges([touched("b", 6, ["b~f~1"]), touched("a", 7, ["a~f~1"])], structural, 100, 9);
	assert.deepEqual([rest.seq, rest.hasMore, rest.lists.destroyed], [9, false, ["a~f~9"]]);
});
