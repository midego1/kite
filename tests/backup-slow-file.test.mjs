import assert from "node:assert/strict";
import test from "node:test";
import { openSqlite } from "./support/backup-databases.mjs";
import { HOUR, lib, MINUTE } from "./support/backup-outage.mjs";
import { fixture, isCopyOf, LIMIT, mailKey, MAILS } from "./support/backup-server.mjs";
import { run, slowLine } from "./support/slow-line.mjs";

/**
 * Mail files that take long, on a clock the test puts forward and a line they share. A file that moves is copied and
 * put back, however long it takes within an hour; one that hangs is given up without a second one beside it, and keeps
 * no place in the queue. On Cloudflare a delivery has the 15 minutes the platform gives, and ends with all it does.
 */
const NODE = { runtime: "node", clock: true };
const WORKERS = { clock: true };
const PLATFORM = { endsAfter: 15 * MINUTE };
const mails = (indexes, minutes) => new Map(indexes.map((index) => [mailKey(index), minutes]));

/** A backup over a slow line. */
async function copies(t, indexes, minutes, { on = NODE, how, limits } = {}) {
	const kite = await fixture(t, openSqlite, on);
	const id = await kite.backUp({ copied: false });
	const line = slowLine(kite, mails(indexes, minutes), how);
	const ran = await run(t, kite, line, limits);
	return { kite, id, line, ran };
}

/** All mail is lost, and comes back from its backup over a slow line. */
async function restores(t, indexes, minutes, { on = NODE, how, limits } = {}) {
	const kite = await fixture(t, openSqlite, { ...on });
	const id = await kite.backUp({ copied: false });
	await run(t, kite, slowLine(kite, new Map()));
	await kite.whole(id);
	await kite.files.delete(await kite.keys("inbound/"));
	const names = (await kite.keys("backups/objects/")).filter((key) => indexes.some((index) => isCopyOf(index)(key)));
	const line = slowLine(kite, new Map(names.map((key) => [key, minutes])), how);
	assert.equal(await lib.startBackupObjectsRestore(kite.env, id), "started");
	const ran = await run(t, kite, line, limits);
	const { restored, present, failed, unchecked, interrupted } = JSON.parse((await kite.row(id)).objects_restore);
	return { kite, id, line, ran, result: [interrupted ?? false, restored + present, failed, unchecked ?? 0] };
}

const once = (line) => assert.deepEqual([...new Set(line.together.values())], [1], "two of one file at a time");

/** The backup is short of these alone. */
async function lacks(kite, id, indexes) {
	const { objectsStatus, objectsCount, objectsFailed, completeness } = await kite.listed(id);
	assert.deepEqual(
		[objectsStatus, objectsCount, objectsFailed, completeness],
		["completed", MAILS - indexes.length, indexes.length, "incomplete"],
	);
}

const NEAR = [27, 29];
for (const [name, indexes, minutes, options] of [
	["one of 12 minutes", [27], 12],
	["one of 16 minutes", [27], 16],
	["one of 20 minutes", [27], 20],
	["one of 25 minutes", [27], 25],
	["two of 12 minutes near each other", NEAR, 12],
	["two of 16 minutes near each other", NEAR, 16],
	["two of 25 minutes near each other", NEAR, 25],
	["one that comes all at once after 25 minutes", [27], 25, { how: { silent: true } }],
	["two that come all at once after 16 minutes", NEAR, 16, { how: { silent: true } }],
	["one of 9 minutes on Cloudflare", [27], 9, { on: WORKERS, limits: PLATFORM }],
	["one of 12 minutes on Cloudflare", [27], 12, { on: WORKERS, limits: PLATFORM }],
	["one of 14 minutes on Cloudflare", [27], 14, { on: WORKERS, limits: PLATFORM }],
	["two of 9 minutes on Cloudflare", NEAR, 9, { on: WORKERS, limits: PLATFORM }],
])
	test(`a slow file is copied: ${name}`, LIMIT, async (t) => {
		const { kite, id, line } = await copies(t, indexes, minutes, options);
		await kite.whole(id);
		once(line);
	});

for (const [name, indexes, minutes, options] of [
	["one of 20 minutes", [27], 20],
	["two of 14 minutes near each other", NEAR, 14],
	["one that comes all at once after 25 minutes", [27], 25, { how: { silent: true } }],
	["one of 14 minutes on Cloudflare", [27], 14, { on: WORKERS, limits: PLATFORM }],
])
	test(`a slow file is put back: ${name}`, LIMIT, async (t) => {
		const { line, result } = await restores(t, indexes, minutes, options);
		assert.deepEqual(result, [false, MAILS, 0, 0]);
		once(line);
	});

test("two backups over one slow line are both complete", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite, NODE);
	const ids = [await kite.backUp({ copied: false }), await kite.backUp({ copied: false })];
	await run(t, kite, slowLine(kite, mails([27], 14)));
	for (const id of ids) await kite.whole(id);
});

for (const [name, attempt] of [
	["a backup", copies],
	["a restore", restores],
])
	test(`a file that hangs is left out of ${name}, one try at a time, and holds no place for long`, LIMIT, async (t) => {
		const { kite, id, line, ran, result } = await attempt(t, NEAR, Infinity);
		if (result) assert.deepEqual(result, [false, MAILS - 2, 2, 0]);
		else await lacks(kite, id, NEAR);
		once(line);
		assert.ok(ran.longest < 20, `a delivery kept its place for ${ran.longest} minutes`);
		assert.ok(ran.took < 120, `it took ${ran.took} minutes`);
	});

for (const [where, indexes] of [
	["first of all", [0]],
	["first in its step", [20]],
	["last", [44]],
	["two, first in a step", [20, 21]],
])
	for (const [name, attempt] of [
		["a backup", copies],
		["a restore", restores],
	])
		test(`a file that hangs is left out of ${name} on Cloudflare too: ${where}`, LIMIT, async (t) => {
			const { kite, id, line, result } = await attempt(t, indexes, Infinity, { on: WORKERS, limits: PLATFORM });
			if (result) assert.deepEqual(result, [false, MAILS - indexes.length, indexes.length, 0]);
			else await lacks(kite, id, indexes);
			once(line);
			for (const times of line.begun.values()) assert.ok(times === 3 || times === 4, `begun ${times} times`);
		});

for (const [name, attempt] of [
	["a backup", copies],
	["a restore", restores],
])
	test(`a step of ${name} with many slow files leaves some to the next one`, LIMIT, async (t) => {
		const slow = [21, 23, 25, 27, 29, 31];
		const { kite, id, line, ran, result } = await attempt(t, slow, 14);
		if (result) assert.deepEqual(result, [false, MAILS, 0, 0]);
		else await kite.whole(id);
		assert.deepEqual(
			[...line.begun.values()],
			slow.map(() => 1),
			"each once",
		);
		assert.ok(ran.longest < 45, `a delivery kept its place for ${ran.longest} minutes`);
	});

test("a file whose storage does not listen to a stop is begun only once, and left out", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite, NODE);
	const id = await kite.backUp({ copied: false });
	let begun = 0;
	kite.on.put = (key) => isCopyOf(27)(key) && (begun++, new Promise(() => {}));
	const { longest } = await run(t, kite, slowLine(kite, new Map()));
	await lacks(kite, id, [27]);
	assert.equal(begun, 1);
	assert.ok(longest < 20, `a delivery kept its place for ${longest} minutes`);
});

for (const [name, attempt] of [
	["a backup", copies],
	["a restore", restores],
])
	test(`a trickle is ended after an hour and left out of ${name}`, LIMIT, async (t) => {
		const { kite, id, line, ran, result } = await attempt(t, [27], 100);
		if (result) assert.deepEqual(result, [false, MAILS - 1, 1, 0]);
		else await lacks(kite, id, [27]);
		assert.deepEqual([...line.begun.values()], [1], "not again in this run");
		assert.ok(ran.longest * MINUTE < 1.5 * HOUR, `a delivery kept its place for ${ran.longest} minutes`);
	});

test("what a step still fails at after it was let go is in the log", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite, { ...NODE, mails: 20 });
	const id = await kite.backUp({ copied: false });
	await run(t, kite, slowLine(kite, new Map()));
	await kite.files.delete(await kite.keys("inbound/"));
	const last = (await kite.keys("backups/objects/")).find(isCopyOf(19));
	const line = slowLine(kite, new Map([[last, 12]]), { silent: true });
	const warn = t.mock.method(console, "warn");
	const logged = (event) => warn.mock.calls.some(({ arguments: [text] }) => String(text).includes(event));
	let failed = false;
	const start = Date.now();
	// The file was the last one of the step, which saves what it did once the file is there.
	kite.on.read = (sql) => {
		if (failed || Date.now() - start < 12 * MINUTE || !sql.includes("objects_restore = coalesce")) return;
		failed = true;
		throw new Error("The database does not answer");
	};
	assert.equal(await lib.startBackupObjectsRestore(kite.env, id), "started");
	await run(t, kite, line);
	assert.ok(logged("backup.objects_step_late") && logged("backup.objects_late_step_failed"));
	const { restored, present, failed: lost } = JSON.parse((await kite.row(id)).objects_restore);
	assert.deepEqual([restored + present, lost], [20, 0]);
});

test("a stop ends a copy to a store that does not answer, also while it waits", LIMIT, async () => {
	for (const waits of ["for the file", "for the answer"]) {
		const stopper = new AbortController();
		const body = new ReadableStream({
			start: (it) => waits === "for the answer" && (it.enqueue(new Uint8Array(4)), it.close()),
		});
		let started;
		const waiting = new Promise((resolve) => (started = resolve));
		const store = (bucket, id) => ({ id, bucket });
		let ended = false;
		const target = new lib.S3Bucket(
			{
				endpoint: "files.example.net",
				region: "r",
				bucket: "b",
				addressing: "path",
				accessKeyId: "id",
				secretAccessKey: "s",
			},
			{
				fetch: async (_url, { signal }) =>
					new Promise((_, reject) => {
						signal.addEventListener("abort", () => ((ended = true), reject(signal.reason)));
						started();
					}),
			},
		);
		const source = store({ get: async () => ({ size: 4, body }) }, "sto_a");
		const copy = lib.withProgress({ moved: () => {}, signal: stopper.signal }, () =>
			lib.copyObject(source, { size: 4, etag: "1" }, store(target, "sto_b"), "inbound/1.eml"),
		);
		await waiting;
		stopper.abort(new Error("The file took too long"));
		await assert.rejects(copy, /took too long/);
		assert.ok(ended, waits);
	}
});
