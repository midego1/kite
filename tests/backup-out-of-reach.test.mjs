import assert from "node:assert/strict";
import test from "node:test";
import { DAY, FILES, HOUR, lib, MAILS, MINUTE, outageFixture, rawKey, START } from "./support/backup-outage.mjs";

const between = (from, to) => (now) => now >= from && now < to;
const always = () => true;
const never = () => false;
const text = (bytes) => new TextDecoder().decode(bytes);
/** An old row's cursor: the copy ran before Kite told a file that is gone from one that is out of reach. */
const forgetMark = (db, id) =>
	db.db
		.prepare(
			"UPDATE backups SET objects_cursor = json_remove(objects_cursor, '$.exactAt', '$.unreachable', '$.sample') WHERE id = ?",
		)
		.run(id);

/** What reads fail with while lookups still work: never a reason to end work that can wait. */
const HALF_AWAY = [
	{ status: 500, code: "InternalError" },
	{ status: 502, code: "BadGateway" },
	{ status: 504, code: "GatewayTimeout" },
	{ status: 403, code: "AccessDenied" },
	"network",
	{ status: 400, code: "KMS.DisabledException" },
	{ status: 400, code: "KMS.KMSInvalidStateException" },
];
/** An answer about the object itself, which is one. */
const ARCHIVED = { status: 403, code: "InvalidObjectState" };

test("a short outage during the copy costs the backup nothing: the same run copies the files after all", async (t) => {
	const { down, backUp, row, listed, copied, alerts, work } = await outageFixture(t);
	down.mail = between(START, START + 4 * MINUTE);
	const id = await backUp(START + MINUTE);
	assert.equal(row(id).objects_status, "copying", "it is not done yet");
	assert.equal(row(id).objects_failed, FILES);
	assert.equal(row(id).objects_missing, 0, "nothing was written down as gone");
	assert.equal((await listed(id)).objectsWaiting, true);
	await work();
	const done = row(id);
	assert.deepEqual(
		[done.objects_status, done.objects_count, done.objects_failed, done.objects_missing],
		["completed", FILES, 0, 0],
	);
	assert.equal(copied(id).length, FILES);
	assert.equal((await listed(id)).completeness, "complete");
	assert.deepEqual(await alerts(), []);
	assert.equal((await lib.getBackupHealth(globalThis.__kiteNodeEnv)).level, "ok");
});

test("an outage in the middle: what was copied stays, and only the rest is tried again", async (t) => {
	const { env, queue, down, writes, work, row, copied } = await outageFixture(t);
	const id = await lib.createBackupRecord(env, "manual", "owner");
	await lib.runDatabaseBackup(env, id);
	// The first batch is copied; then the store goes, just as the copy reads its settings again.
	const [first] = queue.splice(0);
	await lib.processBackupObjectsMessage(env, first.body);
	const before = copied(id).length;
	assert.ok(before > 0 && before < FILES, `${before} files are in the backup`);
	const from = Date.now();
	down.mail = between(from, from + 4 * MINUTE);
	lib.clearStorageConfigCache();
	await work(from + MINUTE);
	assert.deepEqual(
		[row(id).objects_count, row(id).objects_failed, row(id).objects_missing],
		[before, FILES - before, 0],
	);
	await work();
	assert.deepEqual([row(id).objects_status, row(id).objects_count, row(id).objects_failed], ["completed", FILES, 0]);
	const files = writes.filter((key) => key.includes("/files/"));
	assert.equal(files.length, FILES, "no file was copied twice");
	assert.equal(new Set(files).size, FILES);
});

test("an outage for the whole run: the backup says it is incomplete, how much and why, and the admin is alerted", async (t) => {
	const { env, down, row, listed, backUp, alerts, request } = await outageFixture(t);
	down.mail = always;
	const id = await backUp();
	assert.ok(Date.now() - START >= 20 * MINUTE, "it waited and tried again before it gave up");
	const done = row(id);
	assert.deepEqual([done.status, done.objects_status], ["completed", "completed"], "the database part is usable");
	assert.deepEqual([done.objects_count, done.objects_failed, done.objects_missing], [0, FILES, 0]);
	const view = await listed(id);
	assert.deepEqual([view.completeness, view.objectsUnreachable, view.objectsWaiting], ["incomplete", FILES, false]);

	const active = await alerts();
	assert.deepEqual(active, [{ rule: "backup_incomplete", fingerprint: id, count: 1 }]);
	assert.match(lib.renderAlertEmail(active, { appName: "Kite" }).text, /Incomplete backups .*: 1/);
	const health = await lib.getBackupHealth(env);
	assert.equal(health.level, "incomplete");
	assert.deepEqual(health.incomplete, { id, notCopied: FILES, unreachable: FILES, copyFailed: false });

	const { status, body } = await request(lib.objectsRoute.GET, "GET", id);
	assert.equal(status, 200);
	assert.equal(body.copy.length, 10);
	assert.deepEqual(body.copy[0], { id: "0", why: "unreachable", name: 'Email "Subject 0"' });
	assert.equal(body.copy[1].name, "A file of mail in another person's mailbox", "no subject of somebody else's mail");
	assert.equal((await request(lib.objectsRoute.GET, "GET", "bak_none")).status, 404);
});

test("the saved storage settings cannot be read: no file is written down as gone", async (t) => {
	const { raw, db, row, backUp } = await outageFixture(t);
	const prepare = db.prepare.bind(db);
	const unread = t.mock.method(raw.DB, "prepare", (sql) => {
		if (/from storage_stores/i.test(sql)) throw new Error("D1_ERROR: secret detail");
		return prepare(sql);
	});
	const id = await backUp();
	assert.deepEqual([row(id).objects_missing, row(id).objects_failed], [0, FILES]);
	unread.mock.restore();
	lib.clearStorageConfigCache();
	assert.equal(await lib.retryBackupObjectsCopy(globalThis.__kiteNodeEnv, id), true);
});

test("a week of incomplete backups never costs the last complete one, and it goes once a newer one is complete", async (t) => {
	const { down, stores, nights, rows, listed, copied } = await outageFixture(t);
	const [good] = await nights(1);
	assert.equal((await listed(good)).completeness, "complete");
	down.mail = always;
	const bad = await nights(9);
	// Five days are kept, so the good one is four days past its age.
	const kept = await listed(good);
	assert.ok(kept, "the last complete backup is still there");
	assert.equal(kept.kept, "complete");
	assert.equal(copied(good).length, FILES, "with its files");
	assert.equal(rows().length, 1 + 6, "the incomplete ones do go by age, so the storage stays bounded");
	assert.ok(!rows().some((row) => row.id === bad[0]));
	for (const id of bad.slice(-5)) assert.equal((await listed(id)).completeness, "incomplete");

	down.mail = never;
	const [better] = await nights(1);
	assert.equal((await listed(better)).completeness, "complete");
	await nights(1);
	assert.equal(await listed(good), undefined, "the good one is past its age and replaced");
	assert.deepEqual(copied(good), []);
	assert.ok(![...stores.backups.keys()].some((key) => key.includes(good)), "nothing of it stays behind");
});

test("failed exports do not cost the last good backup either, with or without mail files", async (t) => {
	for (const include of [1, 0]) {
		await t.test(include ? "full backups" : "database only", async (t) => {
			const { db, failing, nights, listed } = await outageFixture(t, {
				settings: `UPDATE backup_settings SET include_objects = ${include};`,
			});
			const [good] = await nights(1);
			failing.backups = (key, method) => method === "PUT";
			for (let night = 0; night < 8; night++) await nights(1).catch(() => t.mock.timers.setTime(Date.now() + DAY));
			assert.ok(db.db.prepare("SELECT count(*) AS n FROM backups WHERE status = 'failed'").get().n >= 5);
			failing.backups = never;
			await lib.deleteExpiredBackups(globalThis.__kiteNodeEnv);
			assert.equal((await listed(good))?.kept, "complete");
		});
	}
});

test("a backup of the database alone does not replace the last complete full one while mail files are asked for", async (t) => {
	const { env, db, setTime, nights, listed } = await outageFixture(t);
	const [good] = await nights(1);
	db.db.exec("UPDATE backup_settings SET include_objects = 0");
	const [plain] = await nights(1);
	db.db.exec("UPDATE backup_settings SET include_objects = 1, enabled = 0");
	setTime(START + 60 * DAY);
	await lib.deleteExpiredBackups(env);
	assert.equal((await listed(good))?.kept, "complete");
	assert.equal((await listed(plain))?.kept, "database", "and the newest database is kept as well");
	// Without mail files asked for, the full one is kept 30 days longer and then goes.
	db.db.exec("UPDATE backup_settings SET include_objects = 0");
	await lib.deleteExpiredBackups(env);
	assert.equal(await listed(good), undefined);
	assert.ok(await listed(plain));
});

test("a file that is really gone stays missing, counted apart, and does not make a backup incomplete", async (t) => {
	const { env, stores, row, listed, backUp, alerts, request } = await outageFixture(t);
	stores.mail.delete(rawKey(7));
	const id = await backUp();
	assert.equal(Date.now(), START, "there is nothing to wait for");
	assert.deepEqual([row(id).objects_count, row(id).objects_missing, row(id).objects_failed], [FILES - 1, 1, 0]);
	const view = await listed(id);
	assert.deepEqual([view.completeness, view.objectsUnreachable], ["complete", 0]);
	assert.deepEqual(await alerts(), []);
	assert.equal(await lib.retryBackupObjectsCopy(env, id), false, "looking again would find nothing");
	const { body } = await request(lib.objectsRoute.GET, "GET", id);
	assert.deepEqual(body.copy, [{ id: "0", why: "gone", name: 'Email "Subject 7"' }]);
});

test("gone, unreadable and out of reach are told apart in one backup", async (t) => {
	const { db, stores, failing, listed, row, backUp, request } = await outageFixture(t);
	stores.mail.delete(rawKey(3));
	failing.mail = (key) => key === rawKey(4);
	// One file was moved to a cold store that is out of reach.
	db.db.exec(`
		INSERT INTO storage_stores SELECT 'sto_cold', 'cold', provider, 'cold.files.example.net', region, bucket, addressing, credentials, same_as_binding, status, last_checked_at, last_error, created_at, updated_at FROM storage_stores WHERE id = 'sto_mail';
	`);
	stores.mail.delete(rawKey(5));
	db.db
		.prepare(
			"INSERT INTO object_locations (key, object_class, store_id, size, moved_at) VALUES (?, 'mail', 'sto_cold', 1, 1)",
		)
		.run(rawKey(5));
	const id = await backUp();
	assert.deepEqual([row(id).objects_missing, row(id).objects_failed], [1, 2]);
	assert.equal((await listed(id)).objectsUnreachable, 1);
	const { body } = await request(lib.objectsRoute.GET, "GET", id);
	assert.deepEqual(Object.fromEntries(body.copy.map((file) => [file.name, file.why])), {
		'Email "Subject 3"': "gone",
		'Email "Subject 4"': "failed",
		'Email "Subject 5"': "unreachable",
	});
});

test("Retry copies what a backup is short of from its own list, so mail deleted since keeps its files in it", async (t) => {
	const { env, db, down, row, backUp, work, copied, writes } = await outageFixture(t);
	const id = await backUp();
	assert.equal(copied(id).length, FILES);
	down.mail = always;
	lib.clearStorageConfigCache();
	const short = await backUp();
	assert.equal(row(short).objects_failed, FILES);
	down.mail = never;
	lib.clearStorageConfigCache();
	db.db.exec("DELETE FROM messages WHERE id = 'msg-09'");
	writes.length = 0;
	assert.equal(await lib.retryBackupObjectsCopy(env, short), true);
	await work();
	assert.deepEqual([row(short).objects_count, row(short).objects_failed], [FILES, 0]);
	assert.ok(copied(short).some((key) => key.endsWith(rawKey(9))));
	assert.equal(writes.filter((key) => key.includes("/files/")).length, FILES, "each file is written once");
	assert.equal(await lib.retryBackupObjectsCopy(env, short), false, "there is nothing left to retry");
});

test("an old backup with missing files is neither taken for complete nor kept for ever; Retry settles it", async (t) => {
	const { env, db, stores, setTime, backUp, work, listed, row, request } = await outageFixture(t);
	stores.mail.delete(rawKey(2));
	const old = await backUp();
	forgetMark(db, old);
	assert.equal((await listed(old)).completeness, "unknown");
	const named = async () => (await request(lib.objectsRoute.GET, "GET", old)).body.copy;
	assert.deepEqual(await named(), [{ id: "0", why: "unknown", name: 'Email "Subject 2"' }], "not said to be gone");
	assert.deepEqual(await lib.getBackupHealth(env).then((health) => health.incomplete), null, "no alarm on a guess");
	setTime(START + 20 * DAY);
	await lib.deleteExpiredBackups(env);
	assert.equal((await listed(old))?.kept, "unknown", "nothing newer is known to be complete");

	globalThis.__testCookies = { ep_session: { value: await lib.createSession(env, "owner") } };
	assert.equal(await lib.retryBackupObjectsCopy(env, old), true);
	await work();
	assert.equal((await named())[0].why, "gone", "now it is known");
	assert.equal((await listed(old)).completeness, "complete", "the file is really gone, so this is all there was");
	assert.deepEqual([row(old).objects_missing, row(old).objects_count], [1, FILES - 1]);

	forgetMark(db, old);
	// A plain database backup, so the newest export is another one.
	db.db.exec("UPDATE backup_settings SET include_objects = 0");
	await backUp();
	db.db.exec("UPDATE backup_settings SET include_objects = 1");
	setTime(START + 36 * DAY);
	await lib.deleteExpiredBackups(env);
	assert.equal(await listed(old), undefined, "30 days past the limit it goes");
});

test("an old backup in which nothing was missing counts as complete", async (t) => {
	const { db, backUp, listed } = await outageFixture(t);
	const old = await backUp();
	forgetMark(db, old);
	assert.equal((await listed(old)).completeness, "complete");
});

test("restoring mail files in an outage overwrites nothing, says what did not come back, and works afterwards", async (t) => {
	const { env, stores, down, originals, writes, backUp, row, work, files } = await outageFixture(t);
	const id = await backUp();
	stores.mail.set(rawKey(6), new TextEncoder().encode("newer than the backup"));
	stores.mail.delete(rawKey(8));
	down.mail = always;
	lib.clearStorageConfigCache();
	writes.length = 0;
	assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
	await work();
	let result = JSON.parse(row(id).objects_restore);
	assert.deepEqual([result.restored, result.present, result.failed, result.unreachable], [0, 0, 0, FILES]);
	assert.equal(result.sample[0].why, "unreachable");
	assert.deepEqual(writes, []);
	assert.equal((await files.list({ prefix: "inbound/" })).objects.length, 0, "no second copy in the default store");
	assert.equal(text(stores.mail.get(rawKey(6))), "newer than the backup");
	assert.equal(row(id).objects_failed, 0, "the restore does not change what the backup holds");

	down.mail = never;
	lib.clearStorageConfigCache();
	assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
	await work();
	result = JSON.parse(row(id).objects_restore);
	assert.deepEqual([result.restored, result.present, result.unreachable], [1, FILES - 1, 0]);
	assert.deepEqual(stores.mail.get(rawKey(8)), originals.get(rawKey(8)));
	assert.equal(text(stores.mail.get(rawKey(6))), "newer than the backup");
});

test("a short outage only delays a restore of mail files", async (t) => {
	const { env, stores, down, backUp, row, work } = await outageFixture(t);
	const id = await backUp();
	stores.mail.delete(rawKey(8));
	down.mail = between(START, START + 7 * MINUTE);
	lib.clearStorageConfigCache();
	assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
	await work();
	const result = JSON.parse(row(id).objects_restore);
	assert.deepEqual([result.restored, result.present, result.unreachable], [1, FILES - 1, 0]);
});

test("the store goes out of reach between the look and the write: the original is not overwritten", async (t) => {
	const { env, stores, down, backUp, work, row } = await outageFixture(t);
	const id = await backUp();
	const mine = new TextEncoder().encode("newer than the backup");
	for (let index = 0; index < MAILS; index++) stores.mail.set(rawKey(index), mine);
	assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
	// Every other look at the store's name fails, and each read of the config is a new one.
	let looks = 0;
	down.mail = () => looks++ % 2 === 1;
	const head = t.mock.method(Date, "now", () => START + HOUR + looks++ * 6_000);
	await work();
	head.mock.restore();
	for (let index = 0; index < MAILS; index++)
		assert.equal(text(stores.mail.get(rawKey(index))), "newer than the backup", rawKey(index));
	assert.equal(row(id).objects_status, "completed");
});

test("a store that is lost for good: with mail on another store the files come back", async (t) => {
	const { env, db, down, files, backUp, row, work } = await outageFixture(t);
	const id = await backUp();
	down.mail = always;
	db.db.exec(
		"UPDATE storage_routes SET store_id = 'default', previous_store_id = 'sto_mail' WHERE object_class = 'mail'",
	);
	lib.clearStorageConfigCache();
	assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
	await work();
	const result = JSON.parse(row(id).objects_restore);
	assert.deepEqual([result.restored, result.unreachable, result.failed], [FILES, 0, 0]);
	assert.equal(await (await files.get(rawKey(2))).text(), "raw mail 2");
});

test("the backup's own store is out of reach: the restore does not start, or ends saying what it did not reach", async (t) => {
	const { env, stores, down, backUp, row, work } = await outageFixture(t);
	const id = await backUp();
	down.backups = always;
	lib.clearStorageConfigCache();
	await assert.rejects(lib.startBackupObjectsRestore(env, id), /cannot be reached right now/);
	assert.equal(row(id).objects_status, "completed");

	down.backups = never;
	lib.clearStorageConfigCache();
	stores.mail.clear();
	assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
	down.backups = always;
	lib.clearStorageConfigCache();
	await work();
	const result = JSON.parse(row(id).objects_restore);
	assert.deepEqual([result.restored, result.unreachable, result.interrupted], [0, FILES, true]);
});

test("a restore says which files neither the backup nor the storage has", async (t) => {
	const { env, stores, failing, backUp, row, work, request } = await outageFixture(t);
	stores.mail.delete(rawKey(3));
	failing.mail = (key) => key === rawKey(4) || key === rawKey(5);
	const id = await backUp();
	failing.mail = never;
	stores.mail.delete(rawKey(4));
	assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
	await work();
	const result = JSON.parse(row(id).objects_restore);
	assert.deepEqual([result.restored, result.present, result.absent, result.failed], [0, FILES - 2, 2, 0]);
	const { body } = await request(lib.objectsRoute.GET, "GET", id);
	assert.deepEqual(body.restore.map((file) => file.name).sort(), ['Email "Subject 3"', 'Email "Subject 4"']);
	assert.deepEqual(
		body.copy.map((file) => file.why).sort(),
		["failed", "failed", "gone"],
		"still known after a restore",
	);
	assert.equal(await lib.retryBackupObjectsCopy(env, id), true, "and can still be retried");
});

test("restoring the database waits out an outage it meets halfway, instead of rolling back into it", async (t) => {
	const { env, db, down, backUp, work, queue } = await outageFixture(t);
	const id = await backUp();
	db.db.exec("DELETE FROM messages WHERE id = 'msg-11'");
	await lib.startStoredRestore(env, id, "owner");
	const message = queue.shift().body;
	const status = async () => (await lib.readRestoreJob(env.BUCKET)).job;
	// One step per message: check, safety backup, and the first rows.
	await lib.processRestoreMessage(env, message, { chunkMs: 0 });
	await lib.processRestoreMessage(env, queue.shift().body, { chunkMs: 0 });
	await lib.processRestoreMessage(env, queue.shift().body, { chunkMs: 0 });
	const halfway = await status();
	assert.deepEqual([halfway.status, halfway.changed], ["restoring", true]);
	const from = Date.now();
	down.backups = between(from, from + 10 * MINUTE);
	lib.clearStorageConfigCache();
	await work(from + 5 * MINUTE);
	assert.equal((await status()).status, "restoring", "it waits");
	await work();
	const done = await status();
	assert.deepEqual([done.status, done.needsRecovery], ["completed", false], done.error);
	assert.ok(db.db.prepare("SELECT id FROM messages WHERE id = 'msg-11'").get());
	assert.ok(Date.now() - from >= 10 * MINUTE);
});

for (const failure of HALF_AWAY) {
	const name = failure === "network" ? "connection lost" : failure.code;
	test(`restoring the database waits while only reads of its backup file fail (${name})`, async (t) => {
		const { env, db, failing, backUp, work, queue } = await outageFixture(t);
		const id = await backUp();
		db.db.exec("DELETE FROM messages WHERE id = 'msg-11'");
		await lib.startStoredRestore(env, id, "owner");
		for (let step = 0; step < 3; step++) await lib.processRestoreMessage(env, queue.shift().body, { chunkMs: 0 });
		const { source, changed } = (await lib.readRestoreJob(env.BUCKET)).job;
		assert.equal(changed, true);
		const until = Date.now() + 10 * MINUTE;
		failing.backups = (key, method) => method === "GET" && key === source.key && Date.now() < until && failure;
		await work();
		const { job } = await lib.readRestoreJob(env.BUCKET);
		assert.deepEqual([job.status, job.needsRecovery], ["completed", false], job.error);
		assert.ok(db.db.prepare("SELECT id FROM messages WHERE id = 'msg-11'").get());
	});

	test(`restoring mail files waits while only reads of the Backups store fail (${name})`, async (t) => {
		const { env, stores, failing, backUp, row, work } = await outageFixture(t);
		const id = await backUp();
		stores.mail.clear();
		assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
		const until = Date.now() + 10 * MINUTE;
		failing.backups = (_key, method) => method === "GET" && Date.now() < until && failure;
		await work();
		const { restored, failed } = JSON.parse(row(id).objects_restore);
		assert.deepEqual([restored, failed], [FILES, 0]);
	});
}

test("restoring the database: a backup file the store refuses halfway is not waited for, and everything goes back", async (t) => {
	const { env, db, failing, backUp, work, queue } = await outageFixture(t);
	const id = await backUp();
	db.db.exec("DELETE FROM messages WHERE id = 'msg-11'");
	await lib.startStoredRestore(env, id, "owner");
	for (let step = 0; step < 3; step++) await lib.processRestoreMessage(env, queue.shift().body, { chunkMs: 0 });
	const { source, changed } = (await lib.readRestoreJob(env.BUCKET)).job;
	assert.equal(changed, true);
	const from = Date.now();
	failing.backups = (key) => key === source.key && ARCHIVED;
	await work();
	const { job } = await lib.readRestoreJob(env.BUCKET);
	assert.deepEqual([job.status, job.needsRecovery], ["rolled_back", false], job.error);
	assert.match(job.error, /does not hand over this file/);
	assert.equal(Date.now(), from, "without waiting");
	assert.equal(db.db.prepare("SELECT id FROM messages WHERE id = 'msg-11'").get(), undefined);
});

test("restoring mail files: a part of the list, or a copy, that the store refuses costs only its own files", async (t) => {
	const { env, stores, failing, backUp, row, work } = await outageFixture(t);
	const id = await backUp();
	const part = manifestFile(stores, id, "manifest/000001.json").read().objects.length;
	stores.mail.clear();
	failing.backups = (key, method) =>
		method === "GET" && (key.endsWith("manifest/000001.json") || key.endsWith(`/files/${rawKey(44)}`)) && ARCHIVED;
	assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
	const from = Date.now();
	await work();
	const result = JSON.parse(row(id).objects_restore);
	assert.deepEqual(
		[result.restored, result.failed, result.unreachable ?? 0, result.interrupted ?? false],
		[FILES - part - 1, part + 1, 0, false],
	);
	assert.equal(Date.now(), from, "without waiting");
});

test("restoring the database: an outage that lasts ends the restore, and one before it changed anything at once", async (t) => {
	const { env, down, backUp, work } = await outageFixture(t);
	const id = await backUp();
	await lib.startStoredRestore(env, id, "owner");
	down.backups = always;
	lib.clearStorageConfigCache();
	await work();
	const { job } = await lib.readRestoreJob(env.BUCKET);
	assert.deepEqual([job.status, job.changed, job.needsRecovery], ["failed", false, false]);
	assert.match(job.error, /cannot be reached right now/);
	assert.equal(Date.now(), START);
});

test("a database error while a restore runs is not taken for a changed schema", async (t) => {
	const { env, raw, db, backUp, queue, work } = await outageFixture(t);
	const id = await backUp();
	await lib.startStoredRestore(env, id, "owner");
	for (let step = 0; step < 3; step++) await lib.processRestoreMessage(env, queue.shift().body, { chunkMs: 0 });
	const prepare = db.prepare.bind(db);
	const failing = t.mock.method(raw.DB, "prepare", (sql) => {
		if (/max\(name\)/.test(sql)) return { first: () => Promise.reject(new Error("D1_ERROR: network connection lost")) };
		return prepare(sql);
	});
	const { body } = queue.shift();
	await assert.rejects(lib.processRestoreMessage(env, body), /network connection lost/);
	failing.mock.restore();
	assert.equal((await lib.readRestoreJob(env.BUCKET)).job.status, "restoring");
	// The queue delivers it again once the lease is over.
	t.mock.timers.setTime(Date.now() + 3 * MINUTE);
	await lib.processRestoreMessage(env, body);
	await work();
	assert.equal((await lib.readRestoreJob(env.BUCKET)).job.status, "completed");
});

test("deleting while the Backups store is out of reach leaves nothing behind that no row names", async (t) => {
	const { env, stores, down, setTime, backUp, nights, work, rows, request } = await outageFixture(t);
	const id = await backUp();
	const [second] = await nights(1);
	down.backups = always;
	lib.clearStorageConfigCache();
	const refused = await request(lib.backupRoute.DELETE, "DELETE", id);
	assert.equal(refused.status, 503);
	assert.match(refused.body.error, /cannot be reached right now/);
	setTime(START + 30 * DAY);
	assert.equal(await lib.deleteExpiredBackups(env), 0);
	assert.equal(rows().length, 2, "the rows stay, so the files are still known");

	down.backups = never;
	lib.clearStorageConfigCache();
	globalThis.__testCookies = { ep_session: { value: await lib.createSession(env, "owner") } };
	assert.equal((await request(lib.backupRoute.DELETE, "DELETE", id)).status, 200);
	// It goes out of reach again before the queue gets to the files.
	const from = Date.now();
	down.backups = between(from, from + 5 * HOUR);
	lib.clearStorageConfigCache();
	await work();
	const left = [...stores.backups.keys()].filter((key) => key.includes(id));
	assert.deepEqual(left, []);
	assert.ok([...stores.backups.keys()].some((key) => key.includes(second)));
});

test("a copy that only waits to try again does not hold up a restore, a delete or the stale check", async (t) => {
	const { env, down, row, listed, backUp, setTime } = await outageFixture(t);
	down.mail = always;
	const waiting = () => backUp(Date.now() + MINUTE);
	const first = await waiting();
	assert.equal(row(first).objects_status, "copying");
	assert.equal(await lib.startBackupObjectsRestore(env, first), "started");
	const third = await waiting();
	assert.equal(await lib.deleteBackup(env, third), true);
	const fourth = await waiting();
	// Its message got lost, as a restart of the server can do.
	setTime(Date.now() + 40 * MINUTE);
	assert.ok((await lib.failStaleBackups(env)) >= 1);
	assert.equal(row(fourth).objects_status, "completed", "it looked at every file, so it is incomplete, not failed");
	assert.equal(row(fourth).error, null);
	assert.equal(row(fourth).objects_failed, FILES);
	const fifth = await waiting();
	assert.equal((await listed(fifth)).completeness, "incomplete");
	assert.ok(await lib.startStoredRestore(env, fifth, "owner"), "nor the restore of the database");
});

/** The manifest file of a backup whose key ends in `name`, read and written as JSON. */
function manifestFile(stores, id, name) {
	const key = [...stores.backups.keys()].find((key) => key.includes(`-${id}/`) && key.endsWith(name));
	return {
		read: () => JSON.parse(text(stores.backups.get(key))),
		write: (value) => stores.backups.set(key, new TextEncoder().encode(JSON.stringify(value))),
	};
}

test("an entry of the manifest that cannot be read never makes a backup complete", async (t) => {
	const { env, db, stores, failing, row, listed, backUp, work } = await outageFixture(t);
	failing.mail = (key) => key === rawKey(44);
	const id = await backUp();
	assert.equal(row(id).objects_failed, 1);
	failing.mail = never;
	const part = manifestFile(stores, id, "manifest/000001.json");
	const damaged = part.read();
	damaged.objects[0].size = "1";
	part.write(damaged);
	// Its mail is deleted since; for one that is still there the retry makes the entry again.
	db.db.prepare("DELETE FROM messages WHERE raw_r2_key = ?").run(damaged.objects[0].key);
	assert.equal(await lib.retryBackupObjectsCopy(env, id), true);
	await work();
	assert.deepEqual([row(id).objects_count, row(id).objects_failed], [FILES - 1, 1], "the file it lost still counts");
	assert.equal((await listed(id)).completeness, "incomplete");
	assert.deepEqual(part.read().objects, [damaged.objects[0]], "and what the list said of it is still there");
});

test("a manifest that is damaged is not gone by: the retry starts over from the database", async (t) => {
	for (const [name, value] of [
		["only its format", { format: "kite-backup-objects" }],
		["no parts for its files", { format: "kite-backup-objects", parts: 0, objects: 40, missing: 0, failed: 1 }],
	]) {
		await t.test(name, async (t) => {
			const { env, stores, failing, row, listed, backUp, work } = await outageFixture(t);
			failing.mail = (key) => key === rawKey(4);
			const id = await backUp();
			manifestFile(stores, id, "/manifest.json").write(value);
			assert.equal(await lib.retryBackupObjectsCopy(env, id), true);
			await work();
			assert.deepEqual([row(id).objects_count, row(id).objects_failed], [FILES - 1, 1]);
			assert.equal((await listed(id)).completeness, "incomplete", "the file still cannot be read");
			failing.mail = never;
			manifestFile(stores, id, "/manifest.json").write(value);
			assert.equal(await lib.retryBackupObjectsCopy(env, id), true);
			await work();
			assert.deepEqual([row(id).objects_count, row(id).objects_failed], [FILES, 0]);
			assert.equal((await listed(id)).completeness, "complete");
		});
	}
});

test("no answer holds the storage key of a file, which can name an attachment the viewer may not see", async (t) => {
	const { env, db, stores, failing, backUp, work, request } = await outageFixture(t);
	const secret = "attachments/msg-01/att-2/salaries.pdf";
	stores.mail.set(secret, new TextEncoder().encode("%PDF"));
	db.db
		.prepare(
			"INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, created_at) VALUES ('att-2', 'msg-01', 'salaries.pdf', 'application/pdf', 4, ?, 1)",
		)
		.run(secret);
	failing.mail = (key) => key === secret;
	const id = await backUp();
	failing.mail = never;
	stores.mail.delete(secret);
	assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
	await work();
	const { body } = await request(lib.objectsRoute.GET, "GET", id);
	const hidden = "A file of mail in another person's mailbox";
	assert.deepEqual(body, {
		copy: [{ id: "0", why: "failed", name: hidden }],
		restore: [{ id: "0", why: "gone", name: hidden }],
	});
	const list = await request(lib.backupsRoute.GET, "GET", id);
	assert.equal(list.status, 200);
	assert.equal(JSON.parse(list.body.backups[0].objectsRestore).absent, 1);
	assert.doesNotMatch(JSON.stringify(list.body), /salaries/);
});

test("a delete or restore that is refused leaves the copy trying again by itself", async (t) => {
	const { env, down, row, listed, backUp, work } = await outageFixture(t);
	down.mail = between(START, START + 4 * MINUTE);
	const id = await backUp(START + MINUTE);
	const waiting = async () => (await listed(id)).objectsWaiting;
	assert.equal(await waiting(), true);
	down.backups = always;
	lib.clearStorageConfigCache();
	await assert.rejects(lib.deleteBackup(env, id), /cannot be reached right now/);
	assert.equal(await waiting(), true, "after a delete");
	await assert.rejects(lib.startBackupObjectsRestore(env, id), /cannot be reached right now/);
	assert.equal(await waiting(), true, "after a restore of its files");
	down.backups = never;
	lib.clearStorageConfigCache();
	const safety = { id: "bak_safety", r2Key: "system/safety.json", size: 2 };
	await env.BUCKET.put(safety.r2Key, "{}");
	const job = { status: "failed", needsRecovery: true, safety };
	await env.BUCKET.put("system/backup-restore.json", JSON.stringify(job));
	await assert.rejects(lib.startStoredRestore(env, id, "owner"), /could not be rolled back/);
	assert.equal(await waiting(), true, "after a restore of the database");
	await work();
	assert.deepEqual([row(id).objects_count, row(id).objects_failed], [FILES, 0]);
});

test("the list of backups is shown, and says so, while the default storage cannot be read", async (t) => {
	const { env, raw, backUp, request } = await outageFixture(t);
	const id = await backUp();
	const { get } = raw.BUCKET;
	raw.BUCKET.get = async () => {
		throw Object.assign(new Error("read failed"), { code: "EIO" });
	};
	const away = await request(lib.backupsRoute.GET, "GET", id);
	assert.deepEqual([away.status, away.body.storageUnreachable], [200, true]);
	assert.deepEqual(
		away.body.backups.map((backup) => [backup.id, backup.completeness]),
		[[id, "complete"]],
	);
	assert.equal(away.body.settings.retentionDays, 5);
	raw.BUCKET.get = get;
	const back = await request(lib.backupsRoute.GET, "GET", id);
	assert.deepEqual([back.status, back.body.storageUnreachable], [200, false]);
	env.DB.db.exec("ALTER TABLE backups RENAME TO backups_away");
	const failed = await request(lib.backupsRoute.GET, "GET", id);
	assert.deepEqual([failed.status, failed.body.error], [500, "Could not read the backups"]);
});

test("mail files are not copied again or restored while the database is being restored", async (t) => {
	const { env, down, row, backUp, work } = await outageFixture(t);
	down.mail = always;
	const id = await backUp();
	down.mail = never;
	lib.clearStorageConfigCache();
	await lib.startStoredRestore(env, id, "owner");
	const before = row(id);
	await assert.rejects(lib.retryBackupObjectsCopy(env, id), /database is being restored/);
	await assert.rejects(lib.startBackupObjectsRestore(env, id), /database is being restored/);
	assert.deepEqual(row(id), before);
	await work();
	assert.equal((await lib.readRestoreJob(env.BUCKET)).job.status, "completed");
	assert.equal(await lib.retryBackupObjectsCopy(env, id), true, "afterwards they are");
	await work();
	assert.deepEqual([row(id).objects_count, row(id).objects_failed], [FILES, 0]);
});

test("the list names the last complete backup however many failed ones are newer", async (t) => {
	const { env, db, setTime, backUp, listed } = await outageFixture(t);
	const good = await backUp();
	db.db.exec("UPDATE backup_settings SET include_objects = 0");
	setTime(START + DAY);
	const plain = await backUp();
	db.db.exec(`UPDATE backup_settings SET include_objects = 1;
		WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1100)
		INSERT INTO backups (id, status, "trigger", created_at) SELECT 'bak_failed_' || i, 'failed', 'manual', ${Math.floor((START + 8 * DAY) / 1000)} + i FROM n;`);
	setTime(START + 9 * DAY);
	assert.equal((await listed(good))?.kept, "complete");
	assert.equal((await listed(plain))?.kept, "database");
	assert.equal((await lib.listBackups(env)).length, 102);
});
