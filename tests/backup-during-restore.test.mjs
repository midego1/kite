import assert from "node:assert/strict";
import test from "node:test";
import { openD1, openSqlite } from "./support/backup-databases.mjs";
import { DAY, HOUR, lib, MINUTE } from "./support/backup-outage.mjs";
import {
	fixture,
	LIMIT,
	mailCount,
	mailKey,
	MAILS,
	RESTORE_JOB,
	restoreHalfway,
	restoreUntil,
	spoil,
} from "./support/backup-server.mjs";

/**
 * Backups while the database is restored: a restore empties the tables and fills them again, call after call, so what
 * reads them meanwhile sees none or some of the rows. On both databases Kite runs on.
 */
const jobOf = async (kite) => (await lib.readRestoreJob(kite.env.BUCKET)).job;

/** The tables in the file of a backup. */
async function exported(kite, id) {
	const { r2_key: key } = await kite.row(id);
	return JSON.parse(await (await kite.files.get(key)).text()).tables;
}

/** A finished backup, its file, and the mail and settings the database has now are the same. */
async function holdsEverything(kite, id) {
	const { status, error, objectsStatus, objectsCount, completeness, size } = await kite.listed(id);
	const tables = await exported(kite, id);
	assert.deepEqual(
		[status, error, objectsStatus, completeness, tables.messages.length, tables.users.length],
		["completed", null, "completed", "complete", await mailCount(kite), 1],
	);
	assert.deepEqual([objectsCount, tables.backup_settings.length], [await mailCount(kite), 1]);
	assert.ok(size > 0);
}

/** A row of one of the last tables, so a restore has to read its file until then. */
const lastRow = (kite) =>
	kite.run(
		"INSERT INTO mailbox_aliases (id, mailbox_id, domain_id, local_part, created_at) VALUES ('alias', 'mailbox-a', 'domain-1', 'info', 1)",
	);
const settingsOf = (kite) => kite.DB.prepare("SELECT * FROM backup_settings").first();
const seconds = (time) => Math.floor(time / 1000);
/** By the clock of the files on disk and of the database, which the test does not set: everything is old. */
const LATER = new Date(Date.UTC(2100, 0));

/** Both files a restore needs are spoiled, so it can neither finish nor put the data back. */
async function restoreStops(kite, id) {
	await restoreHalfway(kite, id);
	const { safety } = await jobOf(kite);
	const good = await (await kite.files.get(safety.r2Key)).text();
	await kite.files.put(safety.r2Key, "x".repeat(good.length));
	await spoil(kite, id);
	return { mend: () => kite.files.put(safety.r2Key, good) };
}

for (const [runtime, open] of [
	["node", openSqlite],
	["D1", openD1],
]) {
	test(`a backup asked for during a restore waits until it is over (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const older = await kite.backUp();
		await restoreHalfway(kite, older);
		const id = await kite.backUp({ copied: false });
		assert.equal((await kite.row(id)).status, "queued");
		await kite.work();
		assert.equal((await jobOf(kite)).status, "completed");
		await holdsEverything(kite, id);
	});

	test(`the nightly backup is made after a restore that runs at its hour (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const older = await kite.backUp();
		await restoreHalfway(kite, older);
		await lib.runScheduledDatabaseBackup(kite.env, new Date());
		await lib.runScheduledDatabaseBackup(kite.env, new Date());
		await kite.work();
		const nightly = (await lib.listBackups(kite.env)).filter((backup) => backup.trigger === "scheduled");
		assert.equal(nightly.length, 1);
		await holdsEverything(kite, nightly[0].id);
	});

	test(`a backup that a restore overtakes is made again after it (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const older = await kite.backUp();
		let overtaken = false;
		kite.on.read = async (sql) => {
			// The export has read the users, not the mail.
			if (overtaken || !/FROM [`"]?messages\b/.test(sql)) return;
			overtaken = true;
			await restoreHalfway(kite, older);
		};
		const id = await kite.backUp({ copied: false });
		kite.on.read = undefined;
		assert.ok(overtaken);
		assert.notEqual((await kite.row(id))?.status, "completed");
		await kite.work();
		await holdsEverything(kite, id);
		const files = (await kite.keys("backups/database/")).filter((key) => key.includes(id));
		assert.deepEqual(files, [(await kite.row(id)).r2_key]);
	});

	test(`a copy that a restore overtakes goes on after it was rolled back (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const older = await kite.backUp();
		for (const when of ["between two steps", "in a step"])
			await t.test(when, async () => {
				const file = await (await kite.files.get((await kite.row(older)).r2_key)).text();
				const id = await kite.backUp({ copied: false });
				assert.equal(await kite.once(), "ok");
				let overtaken = when !== "in a step";
				if (overtaken) await restoreHalfway(kite, older);
				else
					kite.on.read = async (sql) => {
						if (overtaken || !sql.includes("raw_r2_key AS id")) return;
						overtaken = true;
						await restoreHalfway(kite, older);
					};
				const step = kite.queue.findIndex(({ body }) => body.kind === "backup.objects.copy");
				await kite.deliver(kite.queue.splice(step, 1)[0].body);
				kite.on.read = undefined;
				assert.ok(overtaken);
				assert.equal(await mailCount(kite), 0);
				await spoil(kite, older);
				await kite.work();
				assert.equal((await jobOf(kite)).status, "rolled_back");
				await kite.whole(id);
				await kite.restoresAll(id);
				await kite.files.put((await kite.row(older)).r2_key, file);
			});
	});

	test(`a copy does not finish with the mail of another database (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const id = await kite.backUp({ copied: false });
		assert.equal(await kite.once(), "ok");
		const [message] = kite.queue.splice(0);
		kite.wait(MINUTE);
		await kite.run("DELETE FROM messages WHERE raw_r2_key > ?", mailKey(24));
		const other = await lib.createBackupRecord(kite.env, "manual", "owner");
		await kite.run("UPDATE backup_settings SET include_objects = 0");
		await lib.runDatabaseBackup(kite.env, other);
		assert.ok(await lib.startStoredRestore(kite.env, other, "owner"));
		await kite.work();
		kite.wait(MINUTE);
		await kite.deliver(message.body);
		kite.wait(HOUR);
		await lib.failStaleBackups(kite.env);
		await lib.retryBackupObjectsCopy(kite.env, id).catch(() => false);
		await kite.work();
		const { completeness, error } = await kite.listed(id);
		assert.deepEqual([(await exported(kite, id)).messages.length, completeness], [MAILS, "incomplete"]);
		assert.match(error, /replaced by a restore/);
	});

	for (const ends of ["completed", "rolled_back"])
		test(`newer backups stay listed when an older one is restored: ${ends} (${runtime})`, LIMIT, async (t) => {
			const kite = await fixture(t, open);
			const older = await kite.backUp();
			kite.wait(HOUR);
			await kite.receive("inbound/later.eml");
			const newer = await kite.backUp();
			const before = await kite.listed(newer);
			await restoreHalfway(kite, older);
			const { safety } = await jobOf(kite);
			assert.ok(await kite.listed(newer), "also while the restore runs");
			if (ends === "rolled_back") await spoil(kite, older);
			await kite.work();
			assert.equal((await jobOf(kite)).status, ends);
			const stays = async (id, was) => {
				const now = await kite.listed(id);
				for (const key of ["status", "size", "filename", "r2Key", "objectsStatus", "objectsCount", "completeness"])
					assert.deepEqual(now[key], was[key], key);
			};
			await stays(newer, before);
			assert.equal((await kite.listed(safety.id)).size, safety.size);
			// And it is as good as it says.
			assert.ok(await lib.startStoredRestore(kite.env, newer, "owner"));
			await kite.work();
			assert.deepEqual([(await jobOf(kite)).status, await mailCount(kite)], ["completed", MAILS + 1]);
			await kite.restoresAll(newer);
		});

	test(`newer backups stay listed when a restore stops half way (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const older = await kite.backUp();
		const newer = await kite.backUp();
		const { mend } = await restoreStops(kite, older);
		await kite.work();
		const { status, needsRecovery } = await jobOf(kite);
		assert.deepEqual([status, needsRecovery], ["failed", true]);
		await kite.whole(newer);

		// A backup of what is left says so, and does not wait for ever.
		const half = await kite.backUp();
		const { status: made, error } = await kite.listed(half);
		assert.equal(made, "failed");
		assert.match(error, /restore did not finish/);
		await lib.runScheduledDatabaseBackup(kite.env, new Date());
		assert.deepEqual(kite.queue, []);

		await mend();
		assert.ok(await lib.startSafetyRecovery(kite.env, "owner"));
		await kite.work();
		assert.deepEqual([(await jobOf(kite)).status, await mailCount(kite)], ["completed", MAILS]);
		await kite.whole(newer);
		await holdsEverything(kite, await kite.backUp());
	});

	test(`a backup does not wait for a restore that nobody goes on with (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const older = await kite.backUp();
		const copying = await kite.backUp({ copied: false });
		await restoreHalfway(kite, older);
		const id = await kite.backUp({ copied: false });
		// The server stops, and every message that would go on with the restore is lost.
		for (let minutes = 0; kite.queue.some(({ body }) => body.kind !== "backup.restore"); minutes += 5) {
			assert.ok(minutes < 3 * 60, "still waiting");
			kite.queue.splice(0, Infinity, ...kite.queue.filter(({ body }) => body.kind !== "backup.restore"));
			await kite.work({ end: Date.now() + 5 * MINUTE });
			kite.wait(5 * MINUTE);
			await lib.runRestoreMaintenance(kite.env);
		}
		assert.equal((await jobOf(kite)).needsRecovery, true);
		assert.match((await kite.row(id)).error, /restore did not finish/);
		assert.equal((await kite.listed(copying)).completeness, "incomplete");
	});

	test(`a backup whose delete failed does not come back empty (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const older = await kite.backUp();
		kite.wait(DAY);
		const id = await kite.backUp();
		const good = await kite.listed(id);
		// The database refuses the delete, and nobody repeats it.
		await kite.run("CREATE TRIGGER keep BEFORE DELETE ON backups BEGIN SELECT RAISE(ABORT, 'no'); END");
		await assert.rejects(lib.deleteBackup(kite.env, id));
		await kite.run("DROP TRIGGER keep");
		await kite.work({ end: Date.now() + 3.5 * HOUR });
		kite.wait(30 * MINUTE);
		// An older release takes it off the list with the restore, so the row is gone when the last message comes.
		const row = await kite.row(id);
		await kite.run("DELETE FROM backups WHERE id = ?", id);
		await kite.work({ end: Date.now() + 12 * HOUR });
		await kite.run(
			`INSERT INTO backups (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row)
				.map(() => "?")
				.join(", ")})`,
			...Object.values(row),
		);
		assert.deepEqual(await kite.listed(id), good);
		await kite.work();
		await kite.restoresAll(id);
		assert.ok(await lib.startStoredRestore(kite.env, id, "owner"));
		await kite.work();
		assert.equal((await jobOf(kite)).status, "completed");
		assert.ok(await kite.row(older));
	});

	test(`the same with a restore in between, and with a delete during it (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const older = await kite.backUp();
		kite.wait(DAY);
		const failed = await kite.backUp();
		const deleted = await kite.backUp();
		await kite.run("CREATE TRIGGER keep BEFORE DELETE ON backups BEGIN SELECT RAISE(ABORT, 'no'); END");
		await assert.rejects(lib.deleteBackup(kite.env, failed));
		await kite.run("DROP TRIGGER keep");
		await kite.work({ end: Date.now() + 4 * HOUR });
		await restoreHalfway(kite, older);
		const { safety } = await jobOf(kite);
		if (await kite.row(deleted)) assert.equal(await lib.deleteBackup(kite.env, deleted), true);
		await kite.work({ end: Date.now() + 15 * HOUR });
		assert.ok(await lib.startStoredRestore(kite.env, safety.id, "owner"));
		await kite.work();
		assert.equal((await jobOf(kite)).status, "completed");
		for (const backup of await lib.listBackups(kite.env))
			assert.ok(
				await kite.files.head(backup.r2Key),
				`${backup.id} is listed as ${backup.completeness} without its file`,
			);
		assert.ok(await kite.listed(failed));
		assert.equal(await kite.listed(deleted), undefined);
		assert.deepEqual(
			(await kite.keys("backups/")).filter((key) => key.includes(deleted)),
			[],
		);
	});

	test(`the backup a restore uses cannot be deleted meanwhile (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const older = await kite.backUp();
		await restoreHalfway(kite, older);
		const { safety } = await jobOf(kite);
		await kite.files.head(RESTORE_JOB);
		for (const id of [older, safety.id]) await assert.rejects(lib.deleteBackup(kite.env, id), lib.BackupBusyError);
		await kite.work();
		assert.equal((await jobOf(kite)).status, "completed");
		assert.equal(await lib.deleteBackup(kite.env, older), true);
	});

	test(
		`a delete is not repeated when it found the backup listed, and looks twice at a folder (${runtime})`,
		LIMIT,
		async (t) => {
			const kite = await fixture(t, open, { mails: 1 });
			const id = await kite.backUp();
			const { objects_prefix: prefix } = await kite.row(id);
			await kite.deliver({ kind: "backup.objects.delete", prefix });
			assert.deepEqual(kite.queue, []);
			assert.equal(await lib.deleteBackup(kite.env, id), true);
			assert.deepEqual(
				kite.queue.map(({ body, due }) => [body.prefix, due - Date.now()]),
				[`backups/database/${id}/`, prefix].map((folder) => [folder, MINUTE]),
			);
			await kite.work({ end: Date.now() + HOUR });
			assert.deepEqual(await kite.keys("backups/"), []);
			assert.equal(kite.queue.length, 2);
			for (const folder of [`backups/database/${id}/`, prefix]) await kite.files.put(`${folder}late.json`, "{}");
			await kite.work();
			assert.deepEqual(await kite.keys("backups/"), []);
		},
	);

	test(`another install gets the list of the backup, next to its own (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { mails: 1 });
		const theirs = await kite.backUp();
		const file = await kite.backUp();
		const bytes = await (await kite.files.get((await kite.row(file)).r2_key)).arrayBuffer();
		// A new install with a user of its own.
		for (const table of ["backups", "messages", "mailboxes", "domains", "users"])
			await kite.run(`DELETE FROM ${table}`);
		await kite.run(
			"INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('new', 'new@example.com', 'hash', 'New', 'admin', 1, 1)",
		);
		await kite.run("UPDATE backup_settings SET retention_days = 90");
		const own = await lib.createBackupRecord(kite.env, "manual", "new");
		await lib.runDatabaseBackup(kite.env, own);
		await kite.work();
		await lib.startUploadedRestore(kite.env, new Blob([bytes]).stream(), "new");
		await kite.work();
		const { status, safety } = await jobOf(kite);
		assert.equal(status, "completed");
		const listed = (await lib.listBackups(kite.env)).map((backup) => backup.id);
		for (const id of [theirs, own, safety.id]) assert.ok(listed.includes(id), id);
		assert.equal((await settingsOf(kite)).retention_days, 5, "and its settings");
	});

	test(
		`a restore that an older release left half done gets its list from the safety backup (${runtime})`,
		LIMIT,
		async (t) => {
			const kite = await fixture(t, open);
			const older = await kite.backUp();
			const newer = await kite.backUp();
			const { mend } = await restoreStops(kite, older);
			await kite.work();
			// That release took the newer backup off the list, and its job does not say that the list stays.
			const stored = await jobOf(kite);
			await kite.files.put(RESTORE_JOB, JSON.stringify({ ...stored, plan: { ...stored.plan, preserved: [] } }));
			await kite.run("DELETE FROM backups");
			await mend();
			assert.ok(await lib.startSafetyRecovery(kite.env, "owner"));
			await kite.work();
			assert.equal((await jobOf(kite)).status, "completed");
			await kite.whole(newer);
			assert.equal((await kite.listed(stored.safety.id)).status, "completed");
		},
	);

	test(
		`a copy before database updates of a half restored database is no good backup (${runtime})`,
		LIMIT,
		async (t) => {
			const kite = await fixture(t, open);
			const older = await kite.backUp();
			const good = await lib.createSafetyBackup(kite.env, "pre-migration", "owner");
			assert.deepEqual(
				(({ status, error, createdByUserId }) => [status, error, createdByUserId])(await kite.listed(good.id)),
				["completed", null, "owner"],
			);
			await restoreStops(kite, older);
			await kite.work();
			const half = await lib.createSafetyBackup(kite.env, "pre-migration", "owner");
			const { status, error, completeness } = await kite.listed(half.id);
			assert.deepEqual([status, completeness], ["failed", "unfinished"]);
			assert.match(error, /restore did not finish/);
		},
	);

	test(`the list says what waits for a restore, and that is not called interrupted (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const older = await kite.backUp();
		const copying = await kite.backUp({ copied: false });
		await restoreHalfway(kite, older);
		const id = await lib.createBackupRecord(kite.env, "manual", "owner");
		const waits = async () =>
			Object.fromEntries((await lib.listBackups(kite.env)).map((backup) => [backup.id, backup.waitsForRestore]));
		const during = await waits();
		assert.deepEqual([during[older], during[copying], during[id]], [false, true, true]);
		kite.wait(2 * HOUR);
		await lib.failStaleBackups(kite.env);
		assert.deepEqual([(await kite.row(id)).status, (await kite.row(copying)).objects_status], ["queued", "copying"]);
		await kite.work();
		assert.ok(Object.values(await waits()).every((waiting) => !waiting));
		await lib.failStaleBackups(kite.env);
		assert.equal((await kite.row(id)).status, "queued", "its message may still be on its way");
		kite.wait(31 * MINUTE);
		await lib.failStaleBackups(kite.env);
		assert.equal((await kite.row(id)).status, "failed");
	});

	test(`a backup that a restore starts to use while it is deleted stays whole (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { mails: 1 });
		const id = await kite.backUp();
		const queue = kite.env.OUTBOUND_QUEUE;
		const { send } = queue;
		let started = false;
		queue.send = async (...message) => {
			await send.apply(queue, message);
			if (started) return;
			started = true;
			assert.ok(await lib.startStoredRestore(kite.env, id, "owner"));
		};
		await assert.rejects(lib.deleteBackup(kite.env, id), lib.BackupBusyError);
		queue.send = send;
		await kite.work();
		assert.equal((await jobOf(kite)).status, "completed");
		await kite.whole(id);
		assert.equal((await kite.row(id)).created_by_user_id, "owner");
	});

	test(
		`a nightly backup that waited past midnight is made once, also when its queue refuses (${runtime})`,
		LIMIT,
		async (t) => {
			const kite = await fixture(t, open, { mails: 1 });
			const message = { kind: "backup.run", backupId: "", scheduledAt: Date.now() };
			kite.wait(23 * HOUR);
			const queue = kite.env.OUTBOUND_QUEUE;
			const { send } = queue;
			queue.send = async () => {
				throw new Error("refused");
			};
			await assert.rejects(lib.processBackupRunMessage(kite.env, message), /refused/);
			queue.send = send;
			await lib.processBackupRunMessage(kite.env, message);
			await lib.processBackupRunMessage(kite.env, message);
			await kite.work();
			const nightly = (await lib.listBackups(kite.env)).filter((backup) => backup.trigger === "scheduled");
			assert.deepEqual(nightly.map((backup) => backup.status).sort(), ["completed", "failed"]);
		},
	);

	test(`a delete that a restore ends in does not take the file of a listed backup (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { mails: 1 });
		const older = await kite.backUp();
		const id = await kite.backUp();
		const row = await kite.row(id);
		await restoreHalfway(kite, older);
		let ended = false;
		const { DB } = kite.env;
		kite.env.DB = new Proxy(DB, {
			get(target, name) {
				const value = Reflect.get(target, name, target);
				if (name !== "prepare") return typeof value === "function" ? value.bind(target) : value;
				return (sql) => {
					const statement = target.prepare(sql);
					if (!sql.startsWith("DELETE FROM backups WHERE id")) return statement;
					// The restore writes the row back, as one into another install can, and is over before the delete goes on.
					const run = async (bound) => {
						const result = await bound.run();
						const { job } = await lib.readRestoreJob(kite.files);
						await DB.prepare(
							"INSERT INTO backups (id, status, `trigger`, r2_key, filename, size, created_at) VALUES (?, 'completed', 'manual', ?, ?, ?, 1)",
						)
							.bind(id, row.r2_key, row.filename, row.size)
							.run();
						const finishedAt = new Date().toISOString();
						await kite.files.put(RESTORE_JOB, JSON.stringify({ ...job, status: "completed", finishedAt }));
						ended = true;
						return result;
					};
					return { bind: (...values) => ({ run: () => run(statement.bind(...values)) }) };
				};
			},
		});
		await lib.deleteBackup(kite.env, id);
		kite.env.DB = DB;
		assert.ok(ended);
		assert.ok(await kite.row(id));
		assert.ok(await kite.files.get(row.r2_key), "listed, so it has its file");
	});

	test(`an overtaken export leaves no file when its queue refuses (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { mails: 1 });
		const older = await kite.backUp();
		const id = await lib.createBackupRecord(kite.env, "manual", "owner");
		const queue = kite.env.OUTBOUND_QUEUE;
		const { send } = queue;
		let overtaken = false;
		kite.on.read = async (sql) => {
			if (overtaken || !/FROM [`"]?messages\b/.test(sql)) return;
			overtaken = true;
			await restoreHalfway(kite, older);
			queue.send = async () => {
				throw new Error("refused");
			};
		};
		await assert.rejects(lib.runDatabaseBackup(kite.env, id), /refused/);
		kite.on.read = undefined;
		queue.send = send;
		assert.ok(overtaken);
		assert.deepEqual(
			(await kite.keys("backups/database/")).filter((key) => key.includes(id)),
			[],
		);
	});

	for (const ends of ["completed", "rolled_back", "recovered"])
		test(`how long backups are kept is not taken from an old backup: ${ends} (${runtime})`, LIMIT, async (t) => {
			const kite = await fixture(t, open, { mails: 1 });
			await kite.run("UPDATE backup_settings SET retention_days = 7, include_objects = 0");
			const older = await kite.backUp();
			await kite.run("UPDATE backup_settings SET retention_days = 365, schedule_type = 'monthly', schedule_value = 28");
			const kept = await settingsOf(kite);
			const newer = [];
			for (let count = 0; count < 5; count++) {
				kite.wait(9 * DAY);
				newer.push(await kite.backUp());
			}
			if (ends === "recovered") {
				const { mend } = await restoreStops(kite, older);
				await kite.work();
				assert.deepEqual(await settingsOf(kite), kept, "also while half of the data is there");
				await mend();
				assert.ok(await lib.startSafetyRecovery(kite.env, "owner"));
			} else {
				await restoreHalfway(kite, older);
				if (ends === "rolled_back") await spoil(kite, older);
			}
			await kite.work();
			assert.equal((await jobOf(kite)).status, ends === "recovered" ? "completed" : ends);
			assert.deepEqual(await settingsOf(kite), kept);
			kite.wait(HOUR);
			await lib.runScheduledDatabaseBackup(kite.env, new Date());
			await kite.work();
			for (const id of newer) assert.ok(await kite.files.get((await kite.row(id))?.r2_key ?? "none"), id);
		});

	test(`the sweep of original mails stops when a restore overtakes it (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const older = await kite.backUp();
		let pages = 0;
		kite.on.read = async (sql) => {
			if (/distinct [`"]raw_r2_key/i.test(sql) && ++pages === 2) await restoreHalfway(kite, older);
		};
		const swept = await lib.sweepOrphanedRawMail(kite.env, LATER, { pageSize: 20 });
		kite.on.read = undefined;
		assert.equal(pages, 2);
		assert.equal(swept.skipped, "restore");
		assert.equal((await kite.keys("inbound/")).length, MAILS);
		const position = JSON.parse(await (await kite.files.get("system/raw-sweep.json")).text());
		assert.equal(position.after, mailKey(19), "the page it did not judge comes again");
		await kite.work();
		assert.deepEqual([(await jobOf(kite)).status, await mailCount(kite)], ["completed", MAILS]);
	});

	for (const when of ["under way", "that overtakes it", "half done"])
		test(`the daily Drive cleanup removes nothing because of a restore ${when} (${runtime})`, LIMIT, async (t) => {
			const kite = await fixture(t, open, { mails: 1 });
			const add = async (id, { parent = null, status = "ready", trashed = null, expires = null } = {}) => {
				await kite.run(
					`INSERT INTO drive_items (id, owner_id, parent_id, kind, name, size, content_type, object_key, status, trashed_at, upload_expires_at, created_at, updated_at)
					 VALUES (?, 'owner', ?, ?, ?, 4, 'text/plain', ?, ?, ?, ?, 1, 1)`,
					...[id, parent, id === "folder" ? "folder" : "file", id, id === "folder" ? null : `drive/${id}`],
					...[status, trashed, expires],
				);
				if (id !== "folder") await kite.files.put(`drive/${id}`, "file");
			};
			const long = seconds(Date.now() - 90 * DAY);
			await lastRow(kite);
			await add("folder", { trashed: long });
			await add("inside", { parent: "folder" });
			await add("alone", { trashed: long });
			await add("upload", { status: "uploading", expires: long });
			const older = await kite.backUp();
			// Since then they were put back and the upload was finished.
			await kite.run("UPDATE drive_items SET trashed_at = NULL, status = 'ready', upload_expires_at = NULL");
			const live = async () =>
				(await kite.DB.prepare("SELECT id, status, trashed_at FROM drive_items ORDER BY id").all()).results;
			const before = await live();
			const files = await kite.keys("drive/");
			const oldRows = () => kite.DB.prepare("SELECT 1 FROM drive_items WHERE trashed_at IS NOT NULL").first();
			let overtaken = when !== "that overtakes it";
			if (overtaken) await restoreUntil(kite, older, oldRows);
			else
				kite.on.read = async (sql) => {
					if (overtaken || !/from [`"]drive_items/i.test(sql)) return;
					overtaken = true;
					await restoreUntil(kite, older, oldRows);
				};
			let mend;
			if (when === "half done") {
				const { safety } = await jobOf(kite);
				const good = await (await kite.files.get(safety.r2Key)).text();
				mend = () => kite.files.put(safety.r2Key, good);
				await kite.files.put(safety.r2Key, "x".repeat(good.length));
				await spoil(kite, older);
				await kite.work();
				assert.equal((await jobOf(kite)).needsRecovery, true);
			}
			assert.deepEqual(await lib.purgeDrive(kite.env, new Date()), { trashed: 0, uploads: 0 });
			kite.on.read = undefined;
			assert.ok(overtaken);
			assert.deepEqual(await kite.keys("drive/"), files);
			if (mend) {
				await mend();
				assert.ok(await lib.startSafetyRecovery(kite.env, "owner"));
			} else await spoil(kite, older);
			await kite.work();
			assert.equal((await jobOf(kite)).status, mend ? "completed" : "rolled_back");
			assert.deepEqual(await live(), before);
			await kite.run("UPDATE drive_items SET trashed_at = ? WHERE id = 'alone'", long);
			assert.deepEqual(await lib.purgeDrive(kite.env, new Date()), { trashed: 0, uploads: 0 }, "nor just after it");
			kite.wait(7 * DAY);
			assert.deepEqual(await lib.purgeDrive(kite.env, new Date()), { trashed: 1, uploads: 0 }, "a week later it does");
			assert.deepEqual(
				await kite.keys("drive/"),
				files.filter((key) => key !== "drive/alone"),
			);
		});

	test(`the Drive cleanup says what it removed before a restore stopped it (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { mails: 1 });
		// The storage is given up for the one that is long due, so the two are not deleted together.
		const older = await kite.backUp();
		for (const [id, days] of [
			["new", 35],
			["old", 90],
		]) {
			await kite.run(
				`INSERT INTO drive_items (id, owner_id, kind, name, size, object_key, trashed_at, created_at, updated_at)
				 VALUES (?, 'owner', 'file', ?, 4, ?, ?, 1, 1)`,
				...[id, id, `drive/${id}`, seconds(Date.now() - days * DAY)],
			);
			await kite.files.put(`drive/${id}`, "file");
		}
		let started = false;
		kite.on.get = async (key) => {
			if (started || key !== "system/backup-restore.json" || (await kite.keys("drive/")).length !== 1) return;
			started = true;
			await lib.startStoredRestore(kite.env, older, "owner");
		};
		assert.deepEqual(await lib.purgeDrive(kite.env, new Date()), { trashed: 1, uploads: 0 });
		kite.on.get = undefined;
		assert.deepEqual([started, await kite.keys("drive/")], [true, ["drive/old"]]);
	});

	test(
		`mail deleted for good during a restore keeps the files that a row names again (${runtime})`,
		LIMIT,
		async (t) => {
			const kite = await fixture(t, open, { mails: 3 });
			await kite.run("UPDATE users SET trash_retention_days = 30");
			await lastRow(kite);
			await kite.run("UPDATE messages SET status = 'trash' WHERE raw_r2_key <> ?", mailKey(0));
			const older = await kite.backUp();
			// One of the two was put back since.
			await kite.run("UPDATE messages SET status = 'received' WHERE raw_r2_key = ?", mailKey(1));
			const trashed = () => kite.DB.prepare("SELECT count(*) AS n FROM messages WHERE status = 'trash'").first();
			await restoreUntil(kite, older, async () => (await trashed()).n === 2);
			assert.equal(await lib.runTrashRetention(kite.env, LATER), 0, "the retention waits");
			const { results: inTrash } = await kite.DB.prepare(
				"SELECT id, mailbox_id AS mailboxId, raw_r2_key AS rawR2Key, status FROM messages WHERE status = 'trash'",
			).all();
			assert.equal(await lib.permanentlyDeleteMessages(kite.env, lib.getDb(kite.env), "owner", inTrash, "empty"), 2);
			await spoil(kite, older);
			await kite.work();
			assert.deepEqual([(await jobOf(kite)).status, await mailCount(kite)], ["rolled_back", 3]);
			assert.equal((await kite.keys("inbound/")).length, 3);
			assert.equal(await lib.runTrashRetention(kite.env, LATER), 1);
			assert.deepEqual(await kite.keys("inbound/"), [mailKey(0), mailKey(1)]);
		},
	);

	test(`a mailbox that is being deleted waits for a restore (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { mails: 3 });
		await kite.run("UPDATE mailboxes SET disabled = 1");
		const older = await kite.backUp();
		const mailbox = () => kite.DB.prepare("SELECT id FROM mailboxes").first();
		const away = { get: () => Promise.reject(new Error("storage away")) };
		const purge = { kind: "mailbox.purge", mailboxId: "mailbox-a" };
		await lib.processMailboxPurge({ ...kite.env, BUCKET: away }, purge);
		assert.deepEqual([kite.queue.splice(0).map(({ body }) => body), await mailCount(kite)], [[purge], 3]);
		await restoreUntil(kite, older, async () => !(await mailCount(kite)) && (await mailbox()));
		await kite.deliver({ kind: "mailbox.purge", mailboxId: "mailbox-a" });
		assert.ok(await mailbox());
		await kite.work();
		assert.equal((await jobOf(kite)).status, "completed");
		assert.deepEqual([await mailbox(), await mailCount(kite), await kite.keys("inbound/")], [null, 0, []]);
	});

	test(`another backup can be restored when the safety backup is lost (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const older = await kite.backUp();
		const good = await kite.backUp();
		const early = await kite.backUp({ copied: false });
		const { mend } = await restoreStops(kite, older);
		await kite.work({ end: Date.now() + HOUR });
		const { safety, id: stopped } = await jobOf(kite);
		await assert.rejects(lib.startStoredRestore(kite.env, good, "owner"), /Restore the previous data/);
		await mend();
		await assert.rejects(lib.startStoredRestore(kite.env, good, "owner"), /Restore the previous data/);
		await kite.files.delete(safety.r2Key);
		await assert.rejects(lib.startSafetyRecovery(kite.env, "owner"), /Restore another backup/);
		assert.equal((await jobOf(kite)).id, stopped);

		// One that cannot be used changes nothing, and the next can be tried.
		assert.ok(await lib.startStoredRestore(kite.env, older, "owner"));
		await kite.work();
		const failed = await jobOf(kite);
		assert.deepEqual([failed.status, failed.needsRecovery], ["failed", true]);
		// Another recovery that completes while this one is asked for is not replaced by one that saves nothing first.
		const state = "system/backup-restore.json";
		kite.on.read = async (sql) => {
			if (/from [`"]backups/i.test(sql) && kite.on.read)
				await kite.files.put(state, JSON.stringify({ ...failed, status: "completed", needsRecovery: false }));
		};
		await assert.rejects(lib.startStoredRestore(kite.env, good, "owner"), /already running/);
		kite.on.read = undefined;
		await kite.files.put(state, JSON.stringify(failed));

		assert.ok(await lib.startStoredRestore(kite.env, good, "owner"));
		await kite.work();
		const { status, needsRecovery } = await jobOf(kite);
		assert.deepEqual([status, needsRecovery, await mailCount(kite)], ["completed", false, MAILS]);
		await kite.whole(good);
		kite.wait(MINUTE);
		await holdsEverything(kite, await kite.backUp());
		assert.notEqual((await kite.listed(early)).completeness, "complete");
	});
}
