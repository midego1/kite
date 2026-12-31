import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { openSqlite } from "./support/backup-databases.mjs";
import { DAY, DELIVERIES, HOUR, lib, MINUTE } from "./support/backup-outage.mjs";
import { fixture, isCopyOf, LIMIT, mailKey, restoreHalfway, slowStep } from "./support/backup-server.mjs";

/**
 * A queue drops a message after four deliveries, whatever ended them. A step of a copy or restore must have another one
 * by then, and only one, and that may not go on for ever.
 */
const LAST = { final: true };
const MAILS = 24;
const start = async (t, options) => {
	const kite = await fixture(t, openSqlite, { mails: MAILS, ...options });
	return { kite, id: await kite.backUp({ copied: false }) };
};
/** What a delivery does first with the row of its backup, and the five-minute check never. */
const readsRow = (sql) => /"objects_prefix".*"id" = \?/s.test(sql);
/** The messages the queue holds for a step. */
const forStep = (kite, step) => kite.queue.filter(({ body }) => body.step === step);

test("workers that stop before they do anything use up a message, not the copy", LIMIT, async (t) => {
	const { kite, id } = await start(t);
	let deaths = 0;
	kite.on.read = (sql) => (readsRow(sql) && deaths < 6 ? (deaths++, kite.dies()) : undefined);
	await kite.work();
	assert.equal(deaths, 6);
	assert.equal(kite.dropped.length, 1);
	await kite.whole(id);
});

test("a step that stops every worker at once ends, and so do its messages", LIMIT, async (t) => {
	const { kite, id } = await start(t);
	kite.on.read = (sql) => (readsRow(sql) ? kite.dies() : undefined);
	const [first] = kite.queue.splice(0);
	let deliveries = 0;
	for (let message = first; message; message = kite.queue.shift()) {
		assert.ok(++deliveries < 40, "it goes round for ever");
		assert.equal(kite.queue.length, 0, "one message at a time");
		assert.equal(await kite.deliver(message.body, kite.lastOf(message)), "died");
		const [next] = kite.queue.splice(0);
		kite.again(message);
		if (next) kite.queue.push(next);
	}
	assert.equal(deliveries, 24);
	kite.on.read = undefined;
	kite.wait(31 * MINUTE);
	await lib.failStaleBackups(kite.env);
	assert.equal((await kite.listed(id)).objectsStatus, "failed");
	assert.equal(await lib.retryBackupObjectsCopy(kite.env, id), true);
	await kite.work();
	await kite.whole(id);
});

test("the last delivery that finds its step held leaves one message, not two", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite, { mails: MAILS });
	const { id, body, late } = await slowStep(kite, isCopyOf(21));
	assert.equal(await kite.deliver(body, LAST), "ok");
	assert.equal(forStep(kite, body.step).length, 1);
	await late();
	await kite.work();
	await kite.whole(id);
});

test("the last delivery during a restore of the database leaves one message, not two", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite, { mails: MAILS });
	const older = await kite.backUp();
	await kite.backUp({ copied: false });
	const [{ body }] = kite.queue.splice(0);
	await restoreHalfway(kite, older);
	assert.equal(await kite.deliver(body, LAST), "ok");
	assert.equal(forStep(kite, body.step).filter((message) => message.body.kind === body.kind).length, 1);
	await kite.work();
});

test(
	"a message an older release queued may be at its last delivery, and what follows it is dropped",
	LIMIT,
	async (t) => {
		const { kite, id } = await start(t);
		const [{ body }] = kite.queue.splice(0);
		assert.deepEqual(Object.keys(body).sort(), ["backupId", "kind", "step"]);
		assert.equal(await kite.deliver(body, LAST), "ok");
		const [next] = forStep(kite, body.step);
		assert.deepEqual(next.body, { ...body, round: 1 });
		assert.ok(next.due - Date.now() > 15 * MINUTE, "not beside a delivery that is still at a file");
		const writes = [];
		await kite.work({ end: next.due - 1 });
		await kite.whole(id);
		kite.on.put = (key) => void writes.push(key);
		await kite.work();
		assert.deepEqual(writes, []);
	},
);

test("a queue that takes no message does not keep the last delivery from its step", LIMIT, async (t) => {
	const { kite, id } = await start(t);
	const [{ body }] = kite.queue.splice(0);
	let refused = 0;
	kite.on.send = () => {
		if (!refused++) throw new Error("The queue does not answer");
	};
	assert.equal(await kite.deliver(body, LAST), "ok");
	assert.deepEqual([refused, forStep(kite, body.step).length, forStep(kite, body.step + 1).length], [2, 0, 1]);
	await kite.work();
	await kite.whole(id);
});

test(
	"a storage that is away at the last delivery makes the step wait, with one message that counts",
	LIMIT,
	async (t) => {
		const { kite, id } = await start(t);
		let away = true;
		// The real clock would wait 15 seconds for each question. Once the storage is back, it has that time.
		const { setTimeout: later } = globalThis;
		t.mock.method(globalThis, "setTimeout", (run, ms, ...args) => later(run, away && ms === 15_000 ? 20 : ms, ...args));
		const from = Date.now();
		kite.on.get = async (key, options) => {
			if (!away || !key.startsWith("inbound/")) return;
			if (!options?.range) await kite.dies();
			throw new Error("The storage does not answer");
		};
		await kite.work({ end: from + 50 * MINUTE });
		assert.ok((await kite.cursor(id)).waits, "the copy waits");
		away = false;
		await kite.work();
		await kite.whole(id);
	},
);

test("both runtimes say which delivery is the last one", () => {
	const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
	assert.match(read("worker.ts"), /processBackupObjectsMessage\(env, msg\.body, \{ final \}\)/);
	assert.match(read("server/index.ts"), /processBackupObjectsMessage\(env, body, delivery\)/);
	assert.match(read("wrangler.jsonc"), /"queue": "kite-outbound",[^}]*"max_retries": 3,/);
	assert.equal(DELIVERIES, 4);
});

test("two restores at the same moment test the storage with a file of their own each", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite, { mails: MAILS });
	const ids = [await kite.backUp(), await kite.backUp()];
	await kite.files.delete(await kite.keys("inbound/"));
	const tests = new Set();
	kite.on.put = (key) => {
		if (key.startsWith("healthcheck/")) tests.add(key);
		return key === mailKey(3) ? kite.dies() : undefined;
	};
	for (const id of ids) assert.equal(await lib.startBackupObjectsRestore(kite.env, id), "started");
	await kite.work();
	assert.deepEqual([...tests].sort(), ids.map((id) => `healthcheck/kite-backup-restore-${id}`).sort());
	assert.deepEqual(await kite.keys("healthcheck/"), []);
	for (const id of ids) {
		const { restored, present, failed } = JSON.parse((await kite.row(id)).objects_restore);
		assert.deepEqual([restored + present, failed], [MAILS - 1, 1]);
	}
});

test("test files a restore left behind go with a nightly run, the old name too", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite, { mails: 1 });
	const old = ["healthcheck/kite-backup-restore", "healthcheck/kite-backup-restore-bak_1"];
	const other = "healthcheck/kite-probe-1";
	for (const key of [...old, other]) await kite.files.put(key, "test");
	kite.wait(DAY);
	const busy = "healthcheck/kite-backup-restore-bak_2";
	await kite.files.put(busy, "test");
	// Its restore is still at it.
	kite.wait(5 * MINUTE);
	await lib.runScheduledDatabaseBackup(kite.env, new Date());
	assert.deepEqual((await kite.keys("healthcheck/")).sort(), [busy, other]);
	kite.wait(2 * HOUR);
	kite.on.list = () => {
		throw new Error("The storage does not answer");
	};
	await lib.runScheduledDatabaseBackup(kite.env, new Date());
	kite.on.list = undefined;
	await lib.runScheduledDatabaseBackup(kite.env, new Date());
	assert.deepEqual(await kite.keys("healthcheck/"), [other]);
});
