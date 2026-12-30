import assert from "node:assert/strict";
import test from "node:test";
import { openD1, openSqlite } from "./support/backup-databases.mjs";
import { DAY, lib, MINUTE } from "./support/backup-outage.mjs";
import { fixture, isCopyOf, LIMIT, mailKey, MAILS, partKey } from "./support/backup-server.mjs";

/**
 * Mail files that stop every worker that touches them, as one that is too large for its memory or never answers. Only
 * those files may be missing from a backup or a restore, with their number, and only while the storage works for others:
 * a storage that is away must not cost healthy files their place.
 */
const from = (first, count) => Array.from({ length: count }, (_, index) => first + index);
const isMail = (key) => key.startsWith("inbound/");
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
		["completed", null, "completed", MAILS - bad.length, bad.length, "incomplete"],
	);
	const health = await lib.getBackupHealth(kite.env);
	assert.deepEqual([health.level, health.incomplete.id, health.incomplete.notCopied], ["incomplete", id, bad.length]);
	const copies = await kite.keys("backups/objects/");
	for (const index of from(0, MAILS))
		assert.equal(copies.some(isCopyOf(index)), !bad.includes(index), `the copy of ${index}`);
}

/** What a database could make different, on both; the rest on the one that is quick. */
for (const [runtime, open] of [
	["node", openSqlite],
	["D1", openD1],
]) {
	const both = (cases) => cases.filter(([, , quick]) => runtime === "node" || !quick);
	for (const [name, bad] of both([
		["first", [0], "quick"],
		["in the middle", [27], "quick"],
		["last", [44], "quick"],
		["with others in one step", [20, 21, 30, 39]],
		["in two steps", [5, 41], "quick"],
	]))
		test(`a copy goes on without a bad file: ${name} (${runtime})`, LIMIT, async (t) => {
			const kite = await fixture(t, open);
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
		["several in one part", [20, 27, 28, 39]],
	]))
		test(`a restore goes on without a bad file: ${name} (${runtime})`, LIMIT, async (t) => {
			const kite = await fixture(t, open);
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
				[false, MAILS - bad.length, bad.length],
			);
			assert.deepEqual(
				result.sample.map(({ key, why }) => [key, why]),
				bad.map((index) => [mailKey(index), "failed"]),
			);
			kite.on.put = undefined;
			await kite.whole(id);
			assert.equal((await kite.restoresAll(id)).restored, MAILS);
		});

	for (const hangs of [false, true])
		test(
			`a storage that is away for a while costs no file (${hangs ? "hangs" : "fails"}, ${runtime})`,
			LIMIT,
			async (t) => {
				const kite = await fixture(t, open);
				const id = await kite.backUp({ copied: false });
				assert.equal(await kite.once(), "ok");
				// The real clock would wait 15 seconds for each question.
				const { setTimeout: later } = globalThis;
				t.mock.method(globalThis, "setTimeout", (run, ms, ...args) => later(run, ms === 15_000 ? 20 : ms, ...args));
				let away = true;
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
		const kite = await fixture(t, open);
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
		const kite = await fixture(t, open);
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
		if (key.startsWith("healthcheck/")) throw new Error("The storage does not answer");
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

test("a file that never answers gives its place in the queue back", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite);
	const id = await kite.backUp({ copied: false });
	const never = new Promise(() => {});
	kite.on.put = (key) => isCopyOf(27)(key) && never;
	kite.limits.step = 1000;
	// The server has more to live for than this one step.
	const alive = setInterval(() => {}, 1000);
	t.after(() => clearInterval(alive));
	// No delivery stands still, so the test comes to its end, and other work comes to its turn.
	assert.equal(await kite.work(), 0);
	await lacks(kite, id, [27]);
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

test("a very slow file is found by the step that takes over", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite);
	const id = await kite.backUp({ copied: false });
	let slow = 0;
	kite.on.put = async (key) => {
		if (isCopyOf(27)(key) && !slow++) await new Promise((resolve) => setTimeout(resolve, 1500));
	};
	kite.limits.step = 1000;
	await kite.work();
	await kite.whole(id);
	await kite.restoresAll(id);
});
