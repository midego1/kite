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
		const own = await lib.createBackupRecord(kite.env, "manual", "new");
		await lib.runDatabaseBackup(kite.env, own);
		await kite.work();
		await lib.startUploadedRestore(kite.env, new Blob([bytes]).stream(), "new");
		await kite.work();
		const { status, safety } = await jobOf(kite);
		assert.equal(status, "completed");
		const listed = (await lib.listBackups(kite.env)).map((backup) => backup.id);
		for (const id of [theirs, own, safety.id]) assert.ok(listed.includes(id), id);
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
}
