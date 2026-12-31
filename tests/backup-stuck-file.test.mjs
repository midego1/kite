import assert from "node:assert/strict";
import test from "node:test";
import { openD1, openSqlite } from "./support/backup-databases.mjs";
import { DAY, lib, MINUTE, outageFixture, rawKey } from "./support/backup-outage.mjs";
import { fixture, isCopyOf, LIMIT, mailKey, MAILS, partKey } from "./support/backup-server.mjs";

/**
 * Mail files that stop every worker that touches them, as one that is too large for its memory or never answers. Only
 * those files may be missing from a backup or a restore, with their number, and only while the storage works for others:
 * a storage that is away must not cost healthy files their place.
 */
const from = (first, count) => Array.from({ length: count }, (_, index) => first + index);
const isMail = (key) => key.startsWith("inbound/");
/** The small file that shows whether the backup's own folder can be written. */
const isTest = (key) => /^backups\/objects\/[^/]+\/healthcheck$/.test(key);
const isCopy = (key) => /^backups\/objects\/[^/]+\/files\//.test(key);

/** The copies of these mails stop whoever writes them. Answers how often each was begun. */
function stopAtCopies(kite, bad) {
	const begun = new Map();
	kite.on.put = (key) => {
		const index = bad.find((candidate) => isCopyOf(candidate)(key));
		if (index === undefined) return;
		begun.set(index, (begun.get(index) ?? 0) + 1);
		return kite.dies();
	};
	return begun;
}

/** The backup has all but `bad`, and says so everywhere. */
async function lacks(kite, id, bad) {
	const backup = await kite.listed(id);
	assert.deepEqual(
		[backup.status, backup.error, backup.objectsStatus, backup.objectsCount, backup.objectsFailed, backup.completeness],
		["completed", null, "completed", kite.mails - bad.length, bad.length, "incomplete"],
	);
	const health = await lib.getBackupHealth(kite.env);
	assert.deepEqual([health.level, health.incomplete.id, health.incomplete.notCopied], ["incomplete", id, bad.length]);
	const copies = await kite.keys("backups/objects/");
	for (const index of from(0, kite.mails))
		assert.equal(copies.some(isCopyOf(index)), !bad.includes(index), `the copy of ${index}`);
}

/** What a database could make different, on both; the rest on the one that is quick. */
for (const [runtime, open, mails, several] of [
	["node", openSqlite, MAILS, [20, 21, 30, 39]],
	// Two steps are enough to tell the databases apart, and each question takes D1 much longer.
	["D1", openD1, 24, [20, 21, 23]],
]) {
	const both = (cases) => cases.filter(([, , quick]) => runtime === "node" || !quick);
	for (const [name, bad] of both([
		["first", [0], "quick"],
		["in the middle", [27], "quick"],
		["last", [44], "quick"],
		["with others in one step", several],
		["in two steps", [5, 41], "quick"],
	]))
		test(`a copy goes on without a bad file: ${name} (${runtime})`, LIMIT, async (t) => {
			const kite = await fixture(t, open, { mails });
			const id = await kite.backUp({ copied: false });
			const begun = stopAtCopies(kite, bad);
			await kite.work();
			await lacks(kite, id, bad);
			for (const [index, times] of begun) assert.ok(times === 3 || times === 4, `${index} was begun ${times} times`);
			// Retry gives them all their tries again, and leaves them out again.
			begun.clear();
			assert.equal(await lib.retryBackupObjectsCopy(kite.env, id), true);
			await kite.work();
			assert.deepEqual([...begun.keys()].sort(), [...bad].sort());
			await lacks(kite, id, bad);
			kite.on.put = undefined;
			assert.equal(await lib.retryBackupObjectsCopy(kite.env, id), true);
			await kite.work();
			await kite.whole(id);
			await kite.restoresAll(id);
		});

	for (const [name, bad] of both([
		["first", [0], "quick"],
		["last", [44], "quick"],
		["several in one part", several],
	]))
		test(`a restore goes on without a bad file: ${name} (${runtime})`, LIMIT, async (t) => {
			const kite = await fixture(t, open, { mails });
			const id = await kite.backUp();
			await kite.files.delete(await kite.keys("inbound/"));
			kite.on.put = (key) => bad.some((index) => mailKey(index) === key) && kite.dies();
			assert.equal(await lib.startBackupObjectsRestore(kite.env, id), "started");
			await kite.work();
			const row = await kite.row(id);
			const result = JSON.parse(row.objects_restore);
			assert.equal(row.objects_status, "completed");
			assert.deepEqual(
				[result.interrupted ?? false, result.restored + result.present, result.failed],
				[false, kite.mails - bad.length, bad.length],
			);
			assert.deepEqual(
				result.sample.map(({ key, why }) => [key, why]),
				bad.map((index) => [mailKey(index), "failed"]),
			);
			kite.on.put = undefined;
			await kite.whole(id);
			assert.equal((await kite.restoresAll(id)).restored, kite.mails);
		});

	test(`three hangs and then workers that stop at once do not interrupt a copy (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { mails });
		const id = await kite.backUp({ copied: false });
		assert.equal(await kite.once(), "ok");
		const HANGS = 3;
		const PLATFORM = 15 * MINUTE;
		let deliveries = 0;
		// The first three stand still at a file until the platform ends them; the fourth stops before it does anything.
		kite.on.put = (key) => (isCopy(key) && deliveries <= HANGS ? kite.dies() : undefined);
		kite.on.read = (sql) => {
			if (!/"objects_prefix".*"id" = \?/s.test(sql) || ++deliveries !== HANGS + 1) return;
			return kite.dies();
		};
		for (let delivery = 0; delivery < HANGS; delivery++) {
			await kite.work({ end: kite.queue[0].due });
			kite.wait(PLATFORM);
			for (const message of kite.queue) message.due = Date.now() + 10_000;
		}
		assert.equal(deliveries, HANGS);
		await kite.work();
		assert.equal(kite.dropped.length, 1);
		await kite.whole(id);
	});

	for (const hangs of [false, true])
		test(
			`a storage that is away for a while costs no file (${hangs ? "hangs" : "fails"}, ${runtime})`,
			LIMIT,
			async (t) => {
				const kite = await fixture(t, open, { mails });
				const id = await kite.backUp({ copied: false });
				assert.equal(await kite.once(), "ok");
				let away = true;
				// The real clock would wait 15 seconds for each question. Once the storage is back, it has that time.
				const { setTimeout: later } = globalThis;
				t.mock.method(globalThis, "setTimeout", (run, ms, ...args) =>
					later(run, away && ms === 15_000 ? 20 : ms, ...args),
				);
				const never = new Promise(() => {});
				const gone = async (key, value, options) => {
					if (!away || !isMail(key)) return;
					// A worker that waits for a whole file is stopped; the small questions time out or fail.
					if (!(value ?? options)?.range) await kite.dies();
					if (hangs) await never;
					throw new Error("The storage does not answer");
				};
				kite.on.get = gone;
				const start = Date.now();
				await kite.work({ end: start + 40 * MINUTE });
				const run = await kite.cursor(id);
				assert.deepEqual([run.failed, run.stuck], [0, undefined]);
				assert.ok(run.waits, "the copy waits");
				away = false;
				await kite.work();
				await kite.whole(id);
				await kite.restoresAll(id);
			},
		);

	test(`a storage that stays away ends the copy as failed, and no file as bad (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { mails });
		const id = await kite.backUp({ copied: false });
		assert.equal(await kite.once(), "ok");
		kite.on.get = async (key, options) => {
			if (!isMail(key)) return;
			if (!options?.range) await kite.dies();
			throw new Error("The storage does not answer");
		};
		await kite.work();
		const backup = await kite.listed(id);
		assert.deepEqual([backup.objectsStatus, backup.completeness, backup.objectsFailed], ["failed", "incomplete", 0]);
		assert.equal((await kite.cursor(id)).stuck, undefined);
		kite.on.get = undefined;
		assert.equal(await lib.retryBackupObjectsCopy(kite.env, id), true);
		await kite.work();
		await kite.whole(id);
	});

	test(`a list that cannot be written marks no file as bad (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { mails });
		const id = await kite.backUp({ copied: false });
		let deaths = 0;
		kite.on.put = (key) => Number(partKey.exec(key)?.[1]) === 2 && ++deaths < 4 && kite.dies();
		await kite.work();
		await kite.whole(id);
	});
}

test("a copy goes on without a whole step of bad files", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite);
	const id = await kite.backUp({ copied: false });
	const started = Date.now();
	stopAtCopies(kite, from(20, 20));
	await kite.work();
	await lacks(kite, id, from(20, 20));
	assert.ok(Date.now() - started < DAY);
});

test("the next backup tries a bad file again", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite);
	const first = await kite.backUp({ copied: false });
	stopAtCopies(kite, [27]);
	await kite.work();
	await lacks(kite, first, [27]);
	const begun = stopAtCopies(kite, [27]);
	await kite.work();
	const second = await kite.backUp();
	assert.ok(begun.get(27) >= 3);
	await lacks(kite, second, [27]);
	kite.on.put = undefined;
	await kite.whole(await kite.backUp());
});

test("a file that is bad to read is left out too", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite);
	const id = await kite.backUp({ copied: false });
	kite.on.get = (key) => [mailKey(20), mailKey(39)].includes(key) && kite.dies();
	await kite.work();
	await lacks(kite, id, [20, 39]);
});

test("a storage that takes no copies ends the copy as failed, and no file as bad", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite);
	const id = await kite.backUp({ copied: false });
	kite.on.put = async (key) => {
		if (isCopy(key)) await kite.dies();
		if (isTest(key)) throw new Error("The storage does not answer");
	};
	await kite.work();
	const backup = await kite.listed(id);
	assert.deepEqual([backup.objectsStatus, backup.objectsFailed], ["failed", 0]);
	kite.on.put = undefined;
	assert.equal(await lib.retryBackupObjectsCopy(kite.env, id), true);
	await kite.work();
	await kite.whole(id);
});

test("a copy ends as failed when too many files stop it", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite);
	const id = await kite.backUp({ copied: false });
	stopAtCopies(kite, from(5, 40));
	await kite.work();
	const backup = await kite.listed(id);
	assert.deepEqual([backup.objectsStatus, backup.completeness], ["failed", "incomplete"]);
	assert.match(backup.error, /stopped several times at the same place/);
	assert.equal((await kite.cursor(id)).stuck.length, 25);
	// Retry gives every file a new chance.
	kite.on.put = undefined;
	assert.equal(await lib.retryBackupObjectsCopy(kite.env, id), true);
	await kite.work();
	await kite.whole(id);
	await kite.restoresAll(id);
});

test("a storage that is away for a while costs a restore no file", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite);
	const id = await kite.backUp();
	await kite.files.delete(await kite.keys("inbound/"));
	let away = true;
	kite.on.get = async (key, options) => {
		if (!away || !isCopy(key)) return;
		if (!options?.range) await kite.dies();
		throw new Error("The storage does not answer");
	};
	assert.equal(await lib.startBackupObjectsRestore(kite.env, id), "started");
	await kite.work({ end: Date.now() + 30 * MINUTE });
	const run = await kite.cursor(id);
	assert.deepEqual([run.run, run.failed, run.stuck], ["restore", 0, undefined]);
	assert.ok(run.waits, "the restore waits");
	away = false;
	await kite.work();
	const result = JSON.parse((await kite.row(id)).objects_restore);
	assert.deepEqual([result.interrupted ?? false, result.restored, result.failed], [false, MAILS, 0]);
	await kite.whole(id);
});

/** The storage takes the file with `key` at the last try alone, and that worker stops before it hears so. */
function finishesLate(kite, key) {
	let begun = 0;
	kite.on.put = (put) => key(put) && ++begun < 4 && kite.dies();
	kite.answer.put = (_, put) => key(put) && kite.dies();
}
/** The storage tells no checksum of these files. */
const withoutChecksum = (kite, key) => {
	kite.answer.head = (object, asked) =>
		object && key(asked) ? Object.create(object, { checksums: { value: {} } }) : undefined;
};

for (const proven of [true, false]) {
	const name = proven ? "counts" : "counts as unchecked without a checksum";
	test(`a copy that the last try finished after all ${name}`, LIMIT, async (t) => {
		const kite = await fixture(t, openSqlite);
		const id = await kite.backUp({ copied: false });
		finishesLate(kite, isCopyOf(27));
		if (!proven) withoutChecksum(kite, (key) => key === mailKey(27) || isCopyOf(27)(key));
		await kite.work();
		const { objectsCount, objectsFailed, objectsUnchecked, completeness } = await kite.listed(id);
		assert.deepEqual(
			[objectsCount, objectsFailed, objectsUnchecked, completeness],
			[MAILS, 0, proven ? 0 : 1, proven ? "complete" : "unknown"],
		);
		kite.on.put = undefined;
		Object.assign(kite.answer, { put: undefined, head: undefined });
		if (!proven) assert.equal(await lib.retryBackupObjectsCopy(kite.env, id), true);
		await kite.work();
		await kite.whole(id);
		await kite.restoresAll(id);
	});

	test(`a file that the last try put back after all ${name}`, LIMIT, async (t) => {
		const kite = await fixture(t, openSqlite);
		const id = await kite.backUp();
		await kite.files.delete(await kite.keys("inbound/"));
		finishesLate(kite, (key) => key === mailKey(27));
		if (!proven) withoutChecksum(kite, (key) => key === mailKey(27) || isCopyOf(27)(key));
		assert.equal(await lib.startBackupObjectsRestore(kite.env, id), "started");
		await kite.work();
		const result = JSON.parse((await kite.row(id)).objects_restore);
		assert.deepEqual(
			[result.restored + result.present, result.failed, result.unchecked ?? 0],
			[MAILS, 0, proven ? 0 : 1],
		);
	});
}

test("a finished copy counts when its original changed its size after it, and says so", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite);
	const id = await kite.backUp({ copied: false });
	finishesLate(kite, isCopyOf(27));
	const { put } = kite.answer;
	kite.answer.put = async (object, key) => {
		if (isCopyOf(27)(key)) await kite.files.put(mailKey(27), "changed after it was copied");
		return put(object, key);
	};
	await kite.work();
	await kite.whole(id);
	assert.equal((await kite.listed(id)).objectsUnchecked, 0);
	const copy = (await kite.keys("backups/objects/")).find(isCopyOf(27));
	assert.equal(await (await kite.files.get(copy)).text(), `mail ${mailKey(27)}`);
	const parts = (await kite.keys("backups/objects/")).filter((key) => partKey.test(key));
	const lists = await Promise.all(parts.map(async (key) => (await kite.files.get(key)).json()));
	assert.deepEqual([...new Set(lists.flatMap(({ changed }) => changed ?? []))], [mailKey(27)]);
});

test(
	"a file put back from a copy that contradicts its own note counts as unchecked when it is given up",
	LIMIT,
	async (t) => {
		const kite = await fixture(t, openSqlite);
		const id = await kite.backUp();
		const copy = (await kite.keys("backups/objects/")).find(isCopyOf(27));
		const { customMetadata } = await kite.files.head(copy);
		assert.ok(customMetadata["kite-md5"]);
		await kite.files.put(copy, `MAIL ${mailKey(27)}`, { customMetadata });
		await kite.files.delete(await kite.keys("inbound/"));
		finishesLate(kite, (key) => key === mailKey(27));
		assert.equal(await lib.startBackupObjectsRestore(kite.env, id), "started");
		await kite.work();
		const { restored, present, failed, unchecked } = JSON.parse((await kite.row(id)).objects_restore);
		assert.deepEqual([restored + present, failed, unchecked], [MAILS, 0, 1]);
	},
);

test("a copy of another size than its original does not count when a file is given up", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite);
	const id = await kite.backUp({ copied: false });
	finishesLate(kite, isCopyOf(27));
	const { put } = kite.answer;
	kite.answer.put = async (object, key) => {
		if (isCopyOf(27)(key)) await kite.files.put(key, "torn");
		return put(object, key);
	};
	await kite.work();
	const { objectsCount, objectsFailed, completeness } = await kite.listed(id);
	assert.deepEqual([objectsCount, objectsFailed, completeness], [MAILS - 1, 1, "incomplete"]);
});

test("a test file that could not be removed is removed by the next test", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite);
	const id = await kite.backUp({ copied: false });
	stopAtCopies(kite, [27]);
	const tests = [];
	kite.on.delete = (key) => {
		if (isTest(key) && tests.push(key) === 1) throw new Error("The storage does not answer");
	};
	await kite.work();
	await lacks(kite, id, [27]);
	assert.ok(tests.length > 1);
	assert.deepEqual(
		(await kite.keys("")).filter((key) => key.includes("healthcheck")),
		[],
	);
});

for (const away of [true, false])
	test(
		`a file in the cold storage is ${away ? "kept while that is away" : "given up while that works"}`,
		LIMIT,
		async (t) => {
			const kite = await outageFixture(t);
			const id = await lib.createBackupRecord(kite.env, "manual", "owner");
			await lib.runDatabaseBackup(kite.env, id);
			// The other store has the file, and does not say so: it is away, or the file is bad.
			const key = rawKey(0);
			const cursor = (value) =>
				kite.db.db.prepare("UPDATE backups SET objects_cursor = ?, objects_updated_at = 1").run(value);
			kite.db.db
				.prepare(
					"INSERT INTO object_locations (key, object_class, store_id, size, moved_at) VALUES (?, 'mail', 'sto_backups', 1, 1)",
				)
				.run(key);
			kite.stores.mail.delete(key);
			kite.failing.backups = (asked) => asked === key || (away && (!asked || asked.startsWith("inbound/")));
			const [{ body }] = kite.queue.splice(0);
			const run = JSON.parse(kite.row(id).objects_cursor);
			cursor(JSON.stringify({ ...run, leaseUntil: 1, trying: { key, step: run.step, times: 3 } }));
			await lib.processBackupObjectsMessage(kite.env, body);
			const { stuck, waits, failed } = JSON.parse(kite.row(id).objects_cursor);
			assert.deepEqual([stuck, waits, failed], away ? [undefined, 1, 0] : [[key], undefined, 1]);
		},
	);
