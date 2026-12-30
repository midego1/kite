import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { openD1, openSqlite } from "./support/backup-databases.mjs";
import { DAY, HOUR, lib, MINUTE, outageFixture, START } from "./support/backup-outage.mjs";

/**
 * Backups whose work stops halfway, over and over, or comes too late: a worker that dies in a step, a step that
 * outlives its lease, a process that restarts, and files that no row names. On both databases Kite runs on. A worker
 * that dies is a delivery whose promise never ends, after which its message comes again.
 */
const scratch = mkdtempSync(join(tmpdir(), "kite-backup-rare-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const LIMIT = { timeout: 90_000 };
/** Three steps of the walk. */
const MAILS = 45;
/** Children go before their parents. */
const TABLES = ["backups", "messages", "mailboxes", "domains", "users"];
const mailKey = (index) => `inbound/${String(index).padStart(2, "0")}.eml`;
const never = new Promise(() => {});
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fixture(t, open, { mails = MAILS } = {}) {
	const DB = await open(t);
	t.mock.timers.enable({ apis: ["Date"], now: START });
	const files = new lib.FileBucket(mkdtempSync(join(scratch, "files-")));
	const queue = [];
	/** `on[method](key, value)`, awaited before the storage does what it is asked. */
	const on = {};
	const bucket = new Proxy(files, {
		get(target, name) {
			const value = Reflect.get(target, name);
			if (typeof value !== "function") return value;
			return async (...args) => {
				await on[name]?.(...args);
				return value.apply(target, args);
			};
		},
	});
	const send = async (body, options) => {
		await on.send?.(body);
		queue.push({ body: structuredClone(body), due: Date.now() + (options?.delaySeconds ?? 0) * 1000 });
	};
	const env = lib.withStorage({ DB, BUCKET: bucket, OUTBOUND_QUEUE: { send } });
	lib.clearStorageConfigCache();
	const run = (sql, ...params) =>
		DB.prepare(sql)
			.bind(...params)
			.run();
	await DB.batch(TABLES.map((table) => DB.prepare(`DELETE FROM ${table}`)));
	await run(
		"INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('owner', 'owner@example.com', 'hash', 'Owner', 'admin', 1, 1)",
	);
	await run(
		"INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('domain-1', 'owner', 'example.com', 'zone-1', 'active', 1)",
	);
	await run(
		"INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mailbox-a', 'owner', 'domain-1', 'alex', 'personal', 1)",
	);
	const mail = new Map();
	const receive = async (...keys) => {
		const insert = DB.prepare(
			"INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, raw_r2_key, created_at) VALUES (?, 'owner', 'mailbox-a', 'inbound', 'a@outside.test', 'alex@example.com', 'Hi', 'Hello', 'received', ?, 1)",
		);
		await DB.batch(keys.map((key) => insert.bind(`msg-${key}`, key)));
		for (const key of keys) {
			await files.put(key, `mail ${key}`);
			mail.set(key, `mail ${key}`);
		}
	};
	await receive(...Array.from({ length: mails }, (_, index) => mailKey(index)));
	await run(
		"UPDATE backup_settings SET include_objects = 1, enabled = 1, schedule_type = 'daily', retention_enabled = 1, retention_days = 5",
	);

	let die = null;
	/** Stops the delivery that is running, for a hook to await. */
	const dies = () => (die?.(), never);
	const handle = (body) => {
		if (body.kind === "backup.run") return lib.runDatabaseBackup(env, body.backupId, body.waits);
		if (body.kind === "backup.restore") return lib.processRestoreMessage(env, body);
		return lib.processBackupObjectsMessage(env, body);
	};
	/** One delivery: "died" when a hook stopped it, else once it is over. */
	const deliver = (body) => {
		const died = new Promise((resolve) => (die = () => resolve("died")));
		return Promise.race([handle(body).then(() => "ok"), died]);
	};
	/**
	 * What the queue holds, delivered when it is due, with the five-minute check in between; only what is due before
	 * `end`, if given. Answers the deaths.
	 */
	const work = async ({ most = 400, end = Infinity } = {}) => {
		let deaths = 0;
		for (let count = 0; queue.length; count++) {
			assert.ok(count < most, `still busy after ${most} deliveries`);
			queue.sort((a, b) => a.due - b.due);
			if (queue[0].due > end) break;
			const { body, due } = queue.shift();
			t.mock.timers.setTime(Math.max(due, Date.now()));
			await lib.failStaleBackups(env);
			if ((await deliver(body)) === "ok") continue;
			deaths++;
			queue.push({ body, due: Date.now() + 10_000 });
		}
		return deaths;
	};
	/** The next message alone. */
	const once = () => deliver(queue.shift().body);
	const wait = (ms) => t.mock.timers.setTime(Date.now() + ms);
	const row = (id) => DB.prepare("SELECT * FROM backups WHERE id = ?").bind(id).first();
	const cursor = async (id) => JSON.parse((await row(id)).objects_cursor);
	const listed = async (id) => (await lib.listBackups(env)).find((backup) => backup.id === id);
	const backUp = async ({ copied = true } = {}) => {
		const id = await lib.createBackupRecord(env, "manual", "owner");
		await lib.runDatabaseBackup(env, id);
		if (copied) await work();
		return id;
	};
	const keys = async (prefix) => {
		const found = [];
		for (let cursor; ;) {
			const page = await files.list({ prefix, cursor });
			found.push(...page.objects.map((object) => object.key));
			if (!page.truncated) return found;
			({ cursor } = page);
		}
	};
	/** Loses all mail, restores it from the backup and looks at every file. */
	const restoresAll = async (id) => {
		await files.delete(await keys("inbound/"));
		assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
		await work();
		const result = JSON.parse((await row(id)).objects_restore);
		for (const [key, text] of mail) assert.equal(await (await files.get(key))?.text(), text, key);
		assert.deepEqual([result.interrupted ?? false, result.failed], [false, 0]);
		return result;
	};
	const whole = async (id) => {
		const backup = await listed(id);
		assert.deepEqual(
			[backup.status, backup.error, backup.objectsStatus, backup.objectsCount, backup.completeness],
			["completed", null, "completed", mail.size, "complete"],
		);
	};
	/** Resolves once `ready()` holds. */
	const until = async (ready) => {
		for (let turn = 0; turn < 1000 && !ready(); turn++) await pause(5);
		assert.ok(ready(), "it never got there");
	};
	return {
		...{ DB, env, files, queue, on, run, dies, deliver, handle, once, work, wait, row, cursor, listed, backUp, keys },
		...{ restoresAll, whole, until, receive },
	};
}

const partKey = /^backups\/objects\/[^/]+\/manifest\/(\d+)[^/]*\.json$/;
const isCopyOf = (index) => (key) => key.startsWith("backups/objects/") && key.endsWith(`/files/${mailKey(index)}`);

/**
 * A copy whose second step stands still where `blocks(key)` says, in the first delivery alone. `late()` lets it go and
 * waits for it to end.
 */
async function slowStep(kite, blocks) {
	const id = await kite.backUp({ copied: false });
	assert.equal(await kite.once(), "ok");
	assert.equal(kite.queue[0].body.step, 2);
	return { id, ...(await holdStep(kite, blocks)) };
}

/** The same for the step the queue holds. */
async function holdStep(kite, blocks) {
	const blocked = [];
	kite.on.put = async (key) => {
		if (!blocked.length && blocks(key)) await new Promise((resolve) => blocked.push(resolve));
	};
	const [{ body }] = kite.queue.splice(0);
	const slow = kite.handle(body);
	await kite.until(() => blocked.length);
	const late = async () => {
		blocked[0]();
		await slow;
	};
	return { body, late };
}

const RESTORE_JOB = "system/backup-restore.json";
/** Same size, no backup any more: a restore that reads it rolls back. */
const spoil = async (kite, id) => {
	const { r2_key: key, size } = await kite.row(id);
	await kite.files.put(key, "x".repeat(size));
};

/**
 * Restores the database from a backup, and does `during` once while the restore has emptied the table that lists
 * `gone`. With `fails` the restore cannot read on after that, so it puts everything back.
 */
async function restoreDatabase(kite, id, { gone, during, fails = false }) {
	assert.ok(await lib.startStoredRestore(kite.env, id, "owner"));
	const backup = await kite.row(id);
	let met = false;
	// The restore saves where it is before each batch.
	kite.on.put = async (key) => {
		if (met || key !== RESTORE_JOB || (await kite.row(gone))) return;
		met = true;
		await during();
		if (fails) await kite.files.put(backup.r2_key, "x".repeat(backup.size));
	};
	await kite.work({ end: Date.now() + 2 * HOUR });
	kite.on.put = undefined;
	assert.ok(met, "the table was never empty");
	const { job } = await lib.readRestoreJob(kite.env.BUCKET);
	assert.deepEqual([job.status, job.needsRecovery], [fails ? "rolled_back" : "completed", false]);
	return job;
}

/** The late step ends, and what the queue has for now besides the restore is delivered. */
async function lateAndNow(kite, slow) {
	await slow.late();
	const due = kite.queue.splice(0);
	for (const message of due) {
		if (message.due <= Date.now()) await kite.deliver(message.body);
		else kite.queue.push(message);
	}
}

/** A copy that was cut off is failed after a while; Retry then finishes it. */
async function endsWhole(kite, id) {
	kite.wait(31 * MINUTE);
	await lib.failStaleBackups(kite.env);
	assert.equal((await kite.row(id)).objects_status, "failed");
	assert.equal(await lib.retryBackupObjectsCopy(kite.env, id), true);
	await kite.work();
	await kite.whole(id);
	await kite.restoresAll(id);
}

/** Mail that arrives after the slow delivery read which files are next, and before the one that takes over does. */
const ARRIVED = "inbound/25-new.eml";

for (const [runtime, open] of [
	["node", openSqlite],
	["D1", openD1],
]) {
	test(`a copy step that stops every worker ends as failed, and can be retried (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const id = await kite.backUp({ copied: false });
		kite.on.put = (key) => isCopyOf(20)(key) && kite.dies();
		const started = Date.now();
		const deaths = await kite.work({ most: 60 });
		assert.equal(deaths, 4, "the first delivery and three more");
		assert.ok(Date.now() - started < HOUR);
		const backup = await kite.listed(id);
		assert.deepEqual([backup.status, backup.objectsStatus, backup.completeness], ["completed", "failed", "incomplete"]);
		assert.match(backup.error, /stopped several times at the same place/);
		const { level, incomplete } = await lib.getBackupHealth(kite.env);
		assert.deepEqual([level, incomplete.id, incomplete.copyFailed], ["incomplete", id, true]);
		// Retry goes on where it stopped, with all its tries back.
		assert.equal(await lib.retryBackupObjectsCopy(kite.env, id), true);
		assert.equal(await kite.work({ most: 60 }), 4);
		assert.equal((await kite.row(id)).objects_status, "failed");
		kite.on.put = undefined;
		assert.equal(await lib.retryBackupObjectsCopy(kite.env, id), true);
		await kite.work();
		await kite.whole(id);
		await kite.restoresAll(id);
	});

	test(`a copy that is given up can be deleted (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const id = await kite.backUp({ copied: false });
		kite.on.put = (key) => isCopyOf(27)(key) && kite.dies();
		await kite.work({ most: 60 });
		assert.equal(await lib.deleteBackup(kite.env, id), true);
		await kite.work();
		assert.deepEqual(await kite.keys("backups/"), []);
	});

	test(`a copy that moves on is never given up, however often it stops (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const id = await kite.backUp({ copied: false });
		// Each worker lives for one file.
		let step;
		let done;
		const claimed = async () => (await kite.cursor(id)).claim ?? "none";
		kite.on.put = async (key) => {
			if (!key.includes("/files/inbound/")) return;
			const now = await claimed();
			if (now !== step) [step, done] = [now, 0];
			if (++done > 1) await kite.dies();
		};
		const started = Date.now();
		const deaths = await kite.work();
		assert.ok(deaths > 10, `${deaths} deaths`);
		assert.ok(Date.now() - started > 2 * HOUR);
		await kite.whole(id);
		await kite.restoresAll(id);
	});

	test(`a restore that stops every worker ends and can be started again (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const id = await kite.backUp();
		await kite.files.delete(await kite.keys("inbound/"));
		kite.on.put = (key) => key === mailKey(27) && kite.dies();
		assert.equal(await lib.startBackupObjectsRestore(kite.env, id), "started");
		// After the first takeover it does one file at a time, so all before the bad one come back.
		await kite.work({ most: 200 });
		const stopped = await kite.row(id);
		assert.equal(stopped.objects_status, "completed");
		const result = JSON.parse(stopped.objects_restore);
		assert.deepEqual([result.interrupted, result.restored + result.present], [true, 27]);
		kite.on.put = undefined;
		await kite.whole(id);
		assert.equal((await kite.restoresAll(id)).restored, MAILS);
	});

	test(`a late step of a restore that was given up does not start it again (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const id = await kite.backUp();
		await kite.files.delete(await kite.keys("inbound/"));
		let slow;
		kite.on.put = (key) => key === mailKey(0) && new Promise((resolve) => (slow = resolve));
		await lib.startBackupObjectsRestore(kite.env, id);
		const [{ body }] = kite.queue.splice(0);
		const late = kite.handle(body);
		await kite.until(() => slow);
		kite.wait(31 * MINUTE);
		await lib.failStaleBackups(kite.env);
		const ended = await kite.row(id);
		assert.deepEqual([ended.objects_status, JSON.parse(ended.objects_restore).interrupted], ["completed", true]);
		slow();
		await late;
		assert.deepEqual([await kite.row(id), kite.queue], [ended, []]);
	});

	test(`a restore that moves on counts each file once (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const id = await kite.backUp();
		let claim;
		let done;
		kite.on.put = async (key) => {
			if (!key.startsWith("inbound/")) return;
			const now = (await kite.cursor(id)).claim;
			if (now !== claim) [claim, done] = [now, 0];
			if (++done > 1) await kite.dies();
		};
		const { restored, present } = await kite.restoresAll(id);
		// What a stopped delivery wrote before it ended is there when the next one looks.
		assert.equal(restored + present, MAILS);
		await kite.whole(id);
	});

	test(`takeovers an older release left in the row do not count for its later steps (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const id = await kite.backUp({ copied: false });
		assert.equal(await kite.once(), "ok");
		// It keeps the keys it does not know and only raises the step.
		const { step, ...rest } = await kite.cursor(id);
		const left = { ...rest, step, claim: "older000", takenOver: { step: step - 1, times: 3 } };
		await kite.run("UPDATE backups SET objects_cursor = ? WHERE id = ?", JSON.stringify(left), id);
		let deaths = 0;
		kite.on.put = (key) => isCopyOf(27)(key) && ++deaths < 4 && kite.dies();
		assert.equal(await kite.work(), 3);
		await kite.whole(id);
	});

	for (const [writer, late] of [
		["this release", (slow) => slow.late()],
		// Which knows of no claim, so it writes under the plain name whenever it gets there.
		["an older release", (slow, kite, part) => kite.files.put(part.key, part.text)],
	])
		test(`a part of the list that ${writer} writes too late replaces nothing (${runtime})`, LIMIT, async (t) => {
			const kite = await fixture(t, open);
			let part;
			const { on } = kite;
			const slow = await slowStep(kite, (key) => Number(partKey.exec(key)?.[1]) === 2);
			const put = on.put;
			on.put = (key, value) => {
				if (Number(partKey.exec(key)?.[1]) === 2) part ??= { key };
				return put(key, value);
			};
			await kite.receive(ARRIVED);
			kite.wait(11 * MINUTE);
			await kite.deliver(slow.body);
			await kite.work();
			await kite.whole(slow.id);
			assert.ok(part);
			const before = await kite.row(slow.id);
			part = {
				key: part.key.replace(/-[^/]*\.json$/, ".json"),
				text: JSON.stringify({ objects: [], missing: [], failed: [] }),
			};
			await late(slow, kite, part);
			assert.deepEqual(await kite.row(slow.id), before);
			await kite.work();
			assert.equal((await kite.restoresAll(slow.id)).restored, MAILS + 1);
			if (writer !== "this release") await slow.late();
		});

	test(`a delivery that lost its step before it wrote its part writes nothing (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const slow = await slowStep(kite, isCopyOf(27));
		kite.wait(11 * MINUTE);
		await kite.deliver(slow.body);
		await kite.work();
		const written = [];
		kite.on.put = (key) => void (key.includes("/manifest") && written.push(key));
		await slow.late();
		assert.deepEqual([written, kite.queue], [[], []]);
		await kite.whole(slow.id);
		await kite.restoresAll(slow.id);
	});

	test(`a late part after the copy was given up and retried replaces nothing (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const slow = await slowStep(kite, (key) => Number(partKey.exec(key)?.[1]) === 2);
		await kite.receive(ARRIVED);
		kite.wait(31 * MINUTE);
		await lib.failStaleBackups(kite.env);
		assert.equal((await kite.row(slow.id)).objects_status, "failed");
		assert.equal(await lib.retryBackupObjectsCopy(kite.env, slow.id), true);
		await kite.work();
		await slow.late();
		await kite.whole(slow.id);
		await kite.restoresAll(slow.id);
	});

	test(`a late step of a deleted backup leaves no file behind (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const slow = await slowStep(kite, isCopyOf(27));
		kite.wait(31 * MINUTE);
		await lib.failStaleBackups(kite.env);
		assert.equal(await lib.deleteBackup(kite.env, slow.id), true);
		await kite.work({ end: Date.now() + 2 * MINUTE });
		assert.deepEqual(await kite.keys("backups/"), []);
		await slow.late();
		assert.notDeepEqual(await kite.keys("backups/"), []);
		await kite.work();
		assert.deepEqual(await kite.keys("backups/"), []);
	});

	for (const fails of [false, true])
		test(
			`a late step during a ${fails ? "failed " : ""}restore of a newer backup removes nothing (${runtime})`,
			LIMIT,
			async (t) => {
				const kite = await fixture(t, open);
				const { id, late } = await slowStep(kite, isCopyOf(27));
				kite.wait(31 * MINUTE);
				await lib.failStaleBackups(kite.env);
				await late();
				const newer = await kite.backUp();
				assert.equal(await lib.retryBackupObjectsCopy(kite.env, id), true);
				const slow = await holdStep(kite, (key) => Number(partKey.exec(key)?.[1]) === 2);
				const before = await kite.keys("backups/objects/");
				assert.ok(before.filter((key) => key.includes(id)).length > 25);
				await restoreDatabase(kite, newer, { gone: id, during: () => lateAndNow(kite, slow), fails });
				const after = new Set(await kite.keys("backups/objects/"));
				assert.deepEqual(
					before.filter((key) => !after.has(key)),
					[],
				);
				await endsWhole(kite, id);
			},
		);

	test(`a late step during a restore that is rolled back leaves its backup whole (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const older = await kite.backUp();
		const slow = await slowStep(kite, isCopyOf(27));
		await restoreDatabase(kite, older, { gone: slow.id, during: () => lateAndNow(kite, slow), fails: true });
		await endsWhole(kite, slow.id);
	});

	test(
		`a backup that a restore took off the list is whole when the next one lists it (${runtime})`,
		LIMIT,
		async (t) => {
			const kite = await fixture(t, open);
			const older = await kite.backUp();
			const slow = await slowStep(kite, isCopyOf(27));
			const { safety } = await restoreDatabase(kite, older, { gone: slow.id, during: () => lateAndNow(kite, slow) });
			assert.equal(await kite.row(slow.id), null);
			kite.wait(DAY);
			await kite.work();
			assert.ok(await lib.startStoredRestore(kite.env, safety.id, "owner"));
			await kite.work({ end: Date.now() + HOUR });
			await endsWhole(kite, slow.id);
		},
	);

	for (const back of [false, true])
		test(
			`a backup deleted during a restore ${back ? "that brings it back is whole" : "leaves nothing behind"} (${runtime})`,
			LIMIT,
			async (t) => {
				const kite = await fixture(t, open);
				const older = await kite.backUp();
				const id = await kite.backUp();
				const its = async () => (await kite.keys("backups/")).filter((key) => key.includes(id));
				const before = await its();
				assert.ok(before.length > MAILS);
				assert.ok(await lib.startStoredRestore(kite.env, older, "owner"));
				let deleted = false;
				kite.on.put = async (key) => {
					// The safety backup lists it still, and the tables are not empty yet.
					if (deleted || key !== RESTORE_JOB) return;
					const { job } = await lib.readRestoreJob(kite.env.BUCKET);
					if (job.status !== "restoring") return;
					deleted = true;
					assert.equal(await lib.deleteBackup(kite.env, id), true);
					kite.wait(2 * MINUTE);
					for (const { body } of kite.queue.splice(0)) await kite.deliver(body);
					assert.deepEqual(await its(), before);
					assert.equal(await lib.deleteExpiredBackups(kite.env), 0);
					if (back) await spoil(kite, older);
				};
				await kite.work({ end: Date.now() + 2 * HOUR });
				kite.on.put = undefined;
				assert.ok(deleted);
				if (back) {
					await kite.work();
					await kite.whole(id);
					assert.deepEqual(await its(), before);
					await kite.restoresAll(id);
					assert.equal(await lib.deleteBackup(kite.env, id), true);
				}
				await kite.work();
				assert.deepEqual([await kite.row(id), await its()], [null, []]);
			},
		);

	test(`a delete under way stops when a restore starts, and goes on after it (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const older = await kite.backUp();
		const id = await kite.backUp();
		const its = async () => (await kite.keys("backups/objects/")).filter((key) => key.includes(id));
		assert.equal(await lib.deleteBackup(kite.env, id), true);
		const before = await its();
		let started = 0;
		kite.on.list = async ({ prefix }) => {
			if (!prefix.includes(id) || !prefix.startsWith("backups/objects/") || started++) return;
			assert.ok(await lib.startStoredRestore(kite.env, older, "owner"));
			// Only the removal is of interest here, not the restore itself.
			kite.queue.splice(0).forEach((message) => message.body.kind !== "backup.restore" && kite.queue.push(message));
		};
		await kite.work({ end: Date.now() + 3 * DAY, most: 1000 });
		kite.on.list = undefined;
		assert.ok(started);
		assert.deepEqual(await its(), before);
		await kite.files.delete(RESTORE_JOB);
		await kite.work();
		assert.deepEqual(await its(), []);
	});

	test(`a backup without trouble has the list it always had (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const id = await kite.backUp();
		const { objects_prefix: prefix } = await kite.row(id);
		assert.deepEqual(
			(await kite.keys(prefix)).filter((key) => key.includes("/manifest")),
			[1, 2, 3]
				.map((part) => `${prefix}manifest/00000${part}.json`)
				.concat(`${prefix}manifest.json`)
				.sort(),
		);
		const run = await kite.cursor(id);
		for (const mark of ["partNames", "contested", "takenOver", "claim"]) assert.equal(run[mark], undefined, mark);
		await kite.restoresAll(id);
	});

	test(`deleting a backup removes every file of it and none of another (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		for (const how of ["by hand", "by age"])
			await t.test(how, async () => {
				const id = await kite.backUp();
				const other = await kite.backUp();
				const left = [`backups/database/${id}/a-late-export.json`, `backups/database/${id}/another.json`];
				// Ids that start with, or end like, that of the deleted one.
				const near = [
					`backups/database/${id}x/kept.json`,
					`backups/database/x${id}/kept.json`,
					`backups/objects/2026-10-01-${id}x/manifest.json`,
					`backups/objects/2026-10-01-bak_x-${id}/manifest.json`,
					`backups/database/${id}.json`,
				];
				for (const key of [...left, ...near]) await kite.files.put(key, "{}");
				const its = async () => (await kite.keys("backups/")).filter((key) => !near.includes(key));
				const others = (await its()).filter((key) => key.includes(other));
				assert.ok(others.length > MAILS);
				if (how === "by hand") assert.equal(await lib.deleteBackup(kite.env, id), true);
				else {
					await kite.run("UPDATE backups SET created_at = created_at - ? WHERE id = ?", (6 * DAY) / 1000, id);
					assert.equal(await lib.deleteExpiredBackups(kite.env), 1);
				}
				await kite.work();
				assert.deepEqual((await its()).sort(), others.sort());
				for (const key of near) assert.ok(await kite.files.head(key), key);
				assert.equal(await lib.deleteBackup(kite.env, other), true);
				await kite.work();
				assert.deepEqual(await its(), []);
				await kite.files.delete(near);
			});
	});

	test(`deleting goes on over more than one page (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { mails: 1 });
		const id = await kite.backUp();
		for (let index = 0; index < 1100; index++) await kite.files.put(`backups/database/${id}/${index}.json`, "");
		assert.equal(await lib.deleteBackup(kite.env, id), true);
		await kite.work();
		assert.deepEqual(await kite.keys("backups/"), []);
	});

	test(`a delete that fails halfway is finished later (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { mails: 3 });
		await t.test("the queue refuses: nothing is removed", async () => {
			const id = await kite.backUp();
			const before = await kite.keys("backups/");
			kite.on.send = () => {
				throw new Error("no queue");
			};
			await assert.rejects(lib.deleteBackup(kite.env, id), /no queue/);
			kite.on.send = undefined;
			assert.deepEqual([await kite.keys("backups/"), (await kite.listed(id)).completeness], [before, "complete"]);
			assert.equal(await lib.deleteBackup(kite.env, id), true);
			await kite.work();
			assert.deepEqual(await kite.keys("backups/"), []);
		});
		await t.test("the storage refuses: it is asked again", async () => {
			const id = await kite.backUp();
			await kite.files.put(`backups/database/${id}/late.json`, "{}");
			assert.equal(await lib.deleteBackup(kite.env, id), true);
			let refusals = 0;
			kite.on.delete = () => {
				if (++refusals <= 5) throw new Error("no delete");
			};
			await kite.work();
			kite.on.delete = undefined;
			assert.ok(refusals > 5);
			assert.deepEqual(await kite.keys("backups/"), []);
		});
		await t.test("the row cannot be deleted: its folders are left alone", async () => {
			const id = await kite.backUp();
			await kite.run("CREATE TRIGGER keep BEFORE DELETE ON backups BEGIN SELECT RAISE(ABORT, 'no'); END");
			await assert.rejects(lib.deleteBackup(kite.env, id));
			await kite.run("DROP TRIGGER keep");
			await kite.work();
			await kite.restoresAll(id);
			assert.equal(await lib.deleteBackup(kite.env, id), true);
			await kite.work();
			assert.deepEqual(await kite.keys("backups/"), []);
		});
	});

	test(`a failed or running backup that has its file is completed (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		for (const status of ["failed", "running"])
			await t.test(status, async () => {
				const id = await kite.backUp({ copied: false });
				kite.queue.splice(0);
				const { r2_key: file } = await kite.row(id);
				// As a second delivery of an older release leaves it.
				await kite.run(
					"UPDATE backups SET status = ?, error = 'no space', objects_status = NULL, objects_cursor = NULL, objects_prefix = NULL WHERE id = ?",
					status,
					id,
				);
				const exports = [];
				kite.on.put = (key) => void (key.startsWith("backups/database/") && exports.push(key));
				assert.equal(await kite.deliver({ kind: "backup.run", backupId: id }), "ok");
				assert.equal(await kite.deliver({ kind: "backup.run", backupId: id }), "ok", "and once more");
				await kite.work();
				assert.deepEqual([exports, (await kite.row(id)).r2_key], [[], file]);
				await kite.whole(id);
			});
	});

	test(`a backup with its file is completed also when the check fails it meanwhile (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { mails: 1 });
		const id = await kite.backUp({ copied: false });
		kite.queue.splice(0);
		await kite.run("UPDATE backups SET status = 'running', objects_status = NULL WHERE id = ?", id);
		kite.wait(31 * MINUTE);
		kite.on.head = async () => {
			kite.on.head = undefined;
			await lib.failStaleBackups(kite.env);
		};
		await kite.deliver({ kind: "backup.run", backupId: id });
		await kite.work();
		await kite.whole(id);
	});

	test(`a failed backup stays as it is when its file is not surely good (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { mails: 1 });
		const cases = {
			"the file is gone": ({ r2_key: key }) => kite.files.delete(key),
			"the file is shorter": ({ r2_key: key }) => kite.files.put(key, "{"),
			"the row knows no size": ({ id }) => kite.run("UPDATE backups SET size = NULL WHERE id = ?", id),
			"the file is another backup's": ({ id }) =>
				kite.run("UPDATE backups SET r2_key = 'backups/database/bak_other/x.json' WHERE id = ?", id),
			"the storage does not answer": () => {
				kite.on.head = () => {
					throw new Error("no answer");
				};
			},
		};
		for (const [name, change] of Object.entries(cases))
			await t.test(name, async () => {
				const id = await kite.backUp({ copied: false });
				kite.queue.splice(0);
				await kite.run(
					"UPDATE backups SET status = 'failed', error = 'no space', objects_status = NULL WHERE id = ?",
					id,
				);
				await change(await kite.row(id));
				const before = await kite.row(id);
				const delivered = kite.deliver({ kind: "backup.run", backupId: id });
				if (name === "the storage does not answer") await assert.rejects(delivered, "the queue tries it again");
				else assert.equal(await delivered, "ok");
				kite.on.head = undefined;
				assert.deepEqual([await kite.row(id), kite.queue], [before, []]);
			});
	});
}

test("a backup in a storage that is out of reach stays as it is, and is completed when it is back", async (t) => {
	const kite = await outageFixture(t);
	const id = await kite.backUp(Date.now());
	kite.queue.splice(0);
	kite.db.db.exec("UPDATE backups SET status = 'failed', error = 'no space', objects_status = NULL");
	kite.down.backups = () => true;
	lib.clearStorageConfigCache();
	const before = kite.row(id);
	await assert.rejects(lib.runDatabaseBackup(kite.env, id));
	assert.deepEqual(kite.row(id), before);
	kite.down.backups = () => false;
	kite.setTime(Date.now() + MINUTE);
	await lib.runDatabaseBackup(kite.env, id);
	await kite.work();
	assert.deepEqual([kite.row(id).status, (await kite.listed(id)).completeness], ["completed", "complete"]);
});

test("deleting follows the short pages of an S3 storage and waits for one that is out of reach", async (t) => {
	const kite = await outageFixture(t);
	const [id, other] = [await kite.backUp(), await kite.backUp()];
	for (let index = 0; index < 50; index++)
		kite.stores.backups.set(`backups/database/${id}/${index}.json`, new Uint8Array(1));
	const others = [...kite.stores.backups.keys()].filter((key) => key.includes(other));
	assert.equal(await lib.deleteBackup(kite.env, id), true);
	const from = Date.now();
	kite.down.backups = (now) => now < from + 5 * HOUR;
	await kite.work();
	assert.deepEqual([...kite.stores.backups.keys()], others);
	assert.ok(Date.now() > from + 5 * HOUR);
});

/** A server on the Node runtime whose process can stop and start again, with the queue it really uses. */
async function server(t) {
	const kite = await fixture(t, openSqlite, { mails: 3 });
	const { env } = kite;
	let live;
	let halted = 0;
	/** As `server/index.ts` starts; `resume` false for a process that is not certain to be the only one. */
	const start = ({ resume = true } = {}) => {
		const queue = new lib.InProcessQueue("kite-outbound", kite.DB.db, { retryDelayMs: 5 });
		t.after(() => queue.stop());
		const resumed = resume ? lib.resumeInterruptedBackups(kite.DB.db, queue.name) : 0;
		env.OUTBOUND_QUEUE = queue;
		queue.setConsumer(kite.handle);
		live = queue;
		return resumed;
	};
	/** Stops the process in its export: nothing of it goes on. */
	const stop = () => {
		live.stop();
		halted++;
	};
	const process = () => halted;
	const messages = () => kite.DB.db.prepare("SELECT body, available_at AS due FROM node_queue_messages").all();
	kite.env = env;
	return { ...kite, start, stop, process, messages, queueNow: () => live };
}

/** Exports that stand still for as long as `hold.on`. */
function holdExports(kite) {
	const hold = { on: true, count: 0 };
	kite.on.put = (key) => {
		if (!key.startsWith("backups/database/") || !hold.on) return;
		hold.count++;
		return never;
	};
	return hold;
}

const settled = async (kite, id) => {
	for (let turn = 0; turn < 1000; turn++) {
		if ((await kite.row(id)).objects_status === "completed") return;
		await pause(5);
	}
	assert.fail(JSON.stringify(await kite.row(id)));
};

test("a restart in the middle of an export starts it again at once", LIMIT, async (t) => {
	const kite = await server(t);
	kite.start();
	const hold = holdExports(kite);
	const id = await lib.createBackupRecord(kite.env, "manual", "owner");
	await kite.env.OUTBOUND_QUEUE.send({ kind: "backup.run", backupId: id });
	await kite.until(() => hold.count === 1);
	kite.stop();
	hold.on = false;
	const before = Date.now();
	assert.equal(kite.start(), 1);
	await settled(kite, id);
	assert.equal(Date.now(), before, "the clock did not have to move");
	await kite.whole(id);
	assert.deepEqual(kite.messages(), []);
	assert.equal((await kite.keys("backups/database/")).length, 1);
	// Another restart has nothing to do.
	kite.stop();
	assert.equal(kite.start(), 0);
});

test("a restart takes the nightly backup along, and makes no second one that day", LIMIT, async (t) => {
	const kite = await server(t);
	kite.start();
	const hold = holdExports(kite);
	void lib.runScheduledDatabaseBackup(kite.env, new Date());
	await kite.until(() => hold.count === 1);
	kite.stop();
	hold.on = false;
	kite.wait(2 * MINUTE);
	assert.equal(kite.start(), 1);
	await lib.runScheduledDatabaseBackup(kite.env, new Date());
	const { results } = await kite.run("SELECT id FROM backups");
	assert.equal(results.length, 1);
	await settled(kite, results[0].id);
	await kite.whole(results[0].id);
	kite.wait(HOUR);
	await lib.runScheduledDatabaseBackup(kite.env, new Date());
	assert.equal((await kite.run("SELECT id FROM backups")).results.length, 1);
});

test("an export that stops the process each time is given up", LIMIT, async (t) => {
	const kite = await server(t);
	kite.start();
	const hold = holdExports(kite);
	const id = await lib.createBackupRecord(kite.env, "manual", "owner");
	await kite.env.OUTBOUND_QUEUE.send({ kind: "backup.run", backupId: id });
	for (const times of [1, 2]) {
		await kite.until(() => hold.count === times);
		kite.stop();
		assert.equal(kite.start(), 1, `restart ${times}`);
	}
	await kite.until(() => hold.count === 3);
	kite.stop();
	assert.equal(kite.start(), 0);
	assert.deepEqual(kite.messages(), []);
	const given = await kite.row(id);
	assert.deepEqual(
		[given.status, given.error],
		["failed", "Backup was interrupted three times, so Kite stopped trying"],
	);
	kite.stop();
	assert.equal(kite.start(), 0, "nor does one more restart begin again");
	assert.deepEqual([await kite.row(id), kite.messages(), hold.count], [given, [], 3]);
});

test("a nightly backup that is given up is the only one of that night", LIMIT, async (t) => {
	const kite = await server(t);
	const night = () => lib.runScheduledDatabaseBackup(kite.env, new Date());
	const made = async () => (await kite.run("SELECT id FROM backups")).results.length;
	kite.start();
	const hold = holdExports(kite);
	void night();
	for (const times of [1, 2, 3]) {
		await kite.until(() => hold.count === times);
		kite.stop();
		kite.wait(MINUTE);
		assert.equal(kite.start(), times < 3 ? 1 : 0);
	}
	hold.on = false;
	// The scheduler of the new process runs in the same hour.
	await night();
	assert.deepEqual([await made(), hold.count], [1, 3]);
	kite.wait(DAY);
	await night();
	assert.equal(await made(), 2);
	// One that failed for another reason is still made again.
	await kite.run("UPDATE backups SET status = 'failed', error = 'no space' WHERE status = 'completed'");
	await night();
	assert.equal(await made(), 3);
	await kite.queueNow().drain();
});

/** A tick of `server/runtime/scheduler.ts` in the hour of the backup, on a fifth minute: the check and the backup start side by side. */
const nightTick = (kite) =>
	Promise.all([lib.failStaleBackups(kite.env, new Date()), lib.runScheduledDatabaseBackup(kite.env, new Date())]);

/** The nightly backup is cut off once; the process is gone. */
async function interruptedNight(t) {
	const kite = await server(t);
	kite.start();
	const hold = holdExports(kite);
	void lib.runScheduledDatabaseBackup(kite.env, new Date());
	await kite.until(() => hold.count === 1);
	const { id } = (await kite.run("SELECT id FROM backups")).results[0];
	kite.stop();
	hold.on = false;
	return { ...kite, id };
}

/** The interrupted one is failed, and that night made exactly one new backup. */
async function madeAgain(kite) {
	const failed = await kite.row(kite.id);
	assert.deepEqual([failed.status, failed.error], ["failed", "Backup was interrupted before it finished"]);
	await nightTick(kite);
	const { results } = await kite.run("SELECT id, status FROM backups WHERE id <> ?", kite.id);
	assert.deepEqual(
		results.map((row) => row.status),
		["completed"],
	);
	await kite.queueNow().drain();
	await kite.whole(results[0].id);
}

test("a nightly backup is made again when the server comes back after more than 30 minutes", LIMIT, async (t) => {
	const kite = await interruptedNight(t);
	kite.wait(35 * MINUTE);
	assert.equal(kite.start(), 0, "it stopped too long ago to start again");
	await nightTick(kite);
	await madeAgain(kite);
});

test("a nightly backup that the check failed is made again by one more start that night", LIMIT, async (t) => {
	const kite = await interruptedNight(t);
	// Not certain to be the only process, so this start leaves the backup to the check.
	kite.start({ resume: false });
	kite.wait(35 * MINUTE);
	assert.equal(await lib.failStaleBackups(kite.env), 1);
	kite.stop();
	assert.equal(kite.start(), 0);
	await nightTick(kite);
	await madeAgain(kite);
});

test("a restart leaves alone what it cannot or need not start again", LIMIT, async (t) => {
	const kite = await server(t);
	const now = Date.now() / 1000;
	const insert = (id, status, started, file) =>
		kite.run(
			"INSERT INTO backups (id, status, `trigger`, created_at, started_at, r2_key) VALUES (?, ?, 'scheduled', ?, ?, ?)",
			...[id, status, started, started, file],
		);
	await insert("bak_old", "running", now - 7200, null);
	await insert("bak_file", "running", now - 60, "backups/database/bak_file/x.json");
	await insert("bak_queued", "queued", now - 60, null);
	await insert("bak_failed", "failed", now - 60, null);
	await insert("bak_done", "completed", now - 60, "backups/database/bak_done/x.json");
	const queue = new lib.InProcessQueue("kite-outbound", kite.DB.db);
	await queue.send({ kind: "backup.run", backupId: "bak_queued" });
	kite.DB.db.exec(
		"INSERT INTO node_queue_messages (queue, body, available_at, created_at) VALUES ('kite-outbound', 'not json', 1, 1)",
	);
	const before = [(await kite.run("SELECT * FROM backups ORDER BY id")).results, kite.messages()];
	assert.equal(lib.resumeInterruptedBackups(kite.DB.db, "kite-outbound"), 0);
	assert.deepEqual([(await kite.run("SELECT * FROM backups ORDER BY id")).results, kite.messages()], before);
	// A database that cannot be asked keeps nothing from starting.
	kite.DB.db.exec("DROP TABLE node_queue_messages");
	await insert("bak_new", "running", now - 60, null);
	assert.equal(lib.resumeInterruptedBackups(kite.DB.db, "kite-outbound"), 0);
	assert.equal((await kite.row("bak_new")).status, "running");
});

test("exports start again only while no other process uses the data directory", LIMIT, async (t) => {
	const home = mkdtempSync(join(scratch, "home-"));
	// A process as `whenAlone` leaves it: here one that was not alone when it started.
	const script = `
		const Database = require("better-sqlite3");
		const lock = new Database(process.argv[1]);
		lock.exec("BEGIN; SELECT count(*) FROM sqlite_master");
		console.log("held");
		setInterval(() => lock.open, 1000);
	`;
	const start = async () => {
		const other = spawn(process.execPath, ["-e", script, join(home, "process.lock")], { stdio: ["ignore", "pipe", 2] });
		t.after(() => other.kill("SIGKILL"));
		await new Promise((resolve) => other.stdout.once("data", resolve));
		// Killed without a chance to let go, as a container is.
		return () =>
			new Promise((resolve) => {
				other.once("exit", resolve);
				other.kill("SIGKILL");
			});
	};
	let ran = 0;
	const alone = (path = home) => lib.whenAlone(path, () => ran++);
	const kill = await start();
	assert.deepEqual([alone(), ran], [false, 0]);
	await kill();
	assert.deepEqual([alone(), ran], [false, 0], "the one that was not alone at its start counts as well");
	const fresh = mkdtempSync(join(scratch, "home-"));
	assert.deepEqual([alone(fresh), alone(fresh), ran], [true, false, 1]);
	assert.deepEqual([alone(join(home, "not-there")), ran], [false, 1]);
});
