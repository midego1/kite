import assert from "node:assert/strict";
import test from "node:test";
import { openD1, openSqlite } from "./support/backup-databases.mjs";
import { DAY, HOUR, lib } from "./support/backup-outage.mjs";
import {
	fixture,
	LIMIT,
	mailCount,
	mailKey,
	restoreDatabase,
	restoreHalfway,
	restoreUntil,
	spoil,
} from "./support/backup-server.mjs";

/**
 * What deletes files after a restore of an older backup: the rows are the older ones then, and only the newer backups
 * still name what came since. And the smaller holes around a restore. On both databases Kite runs on.
 */
const jobOf = async (kite) => (await lib.readRestoreJob(kite.env.BUCKET)).job;
const seconds = (time) => Math.floor(time / 1000);
/** The files on disk have the clock of this machine, which the test does not set: here each is years old. */
function ageFiles(kite) {
	const list = kite.files.list.bind(kite.files);
	kite.files.list = async (options) => {
		const page = await list(options);
		return { ...page, objects: page.objects.map((object) => ({ key: object.key, uploaded: new Date(0) })) };
	};
}

const trashFile = (kite, id) =>
	kite.run(
		`INSERT INTO drive_items (id, owner_id, kind, name, size, content_type, object_key, status, trashed_at, created_at, updated_at)
		 VALUES (?, 'owner', 'file', ?, 4, 'text/plain', ?, 'ready', ?, 1, 1)`,
		...[id, id, `drive/${id}`, seconds(Date.now() - 90 * DAY)],
	);

/** A restore that stops half way: neither its file nor the safety backup can be read. */
async function stopHalfway(kite, id) {
	await restoreHalfway(kite, id);
	const { safety } = await jobOf(kite);
	const file = await (await kite.files.get(safety.r2Key)).text();
	await kite.files.put(safety.r2Key, "x".repeat(file.length));
	await spoil(kite, id);
	await kite.work({ end: Date.now() + 2 * HOUR });
	assert.equal((await jobOf(kite)).needsRecovery, true);
	return safety;
}

for (const [runtime, open] of [
	["node", openSqlite],
	["D1", openD1],
]) {
	test(`going back to a newer backup gives its mail with the originals (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { mails: 2 });
		await kite.run("UPDATE users SET trash_retention_days = 30");
		await kite.run("UPDATE messages SET status = 'trash' WHERE raw_r2_key = ?", mailKey(1));
		// A trigger notes the time of the move, so the test sets it afterwards.
		await kite.run("UPDATE messages SET trashed_at = 1 WHERE status = 'trash'");
		const older = await kite.backUp();
		await kite.run("UPDATE messages SET status = 'received'");
		await kite.receive(mailKey(7));
		const newer = await kite.backUp();
		await restoreDatabase(kite, older, { during: async () => {} });
		assert.equal(await mailCount(kite), 2);
		ageFiles(kite);
		// Six nights.
		for (let night = 0; night < 6; night++) {
			await lib.sweepOrphanedRawMail(kite.env, new Date());
			await lib.runTrashRetention(kite.env, new Date());
			kite.wait(DAY);
		}
		assert.deepEqual(await kite.keys("inbound/"), [mailKey(0), mailKey(1), mailKey(7)]);
		await restoreDatabase(kite, newer, { during: async () => {} });
		assert.equal(await mailCount(kite), 3);
		// The newer data names them all, so nothing goes afterwards either.
		kite.wait(30 * DAY);
		assert.equal((await lib.sweepOrphanedRawMail(kite.env, new Date())).skipped, null);
		assert.equal((await kite.keys("inbound/")).length, 3);
	});

	test(`the sweep of originals goes on a week after a restore (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { mails: 1 });
		const older = await kite.backUp();
		await restoreDatabase(kite, older, { during: async () => {} });
		await kite.files.put(mailKey(8), "nobody names it");
		ageFiles(kite);
		const sweepAt = (time) => lib.sweepOrphanedRawMail(kite.env, new Date(time));
		const { finishedAt } = await jobOf(kite);
		const ended = Date.parse(finishedAt);
		assert.equal((await sweepAt(ended + 7 * DAY - 1)).skipped, "restore");
		assert.equal((await sweepAt(ended + 7 * DAY)).removed, 1);
		assert.deepEqual(await kite.keys("inbound/"), [mailKey(0)]);
	});

	test(
		`a mailbox that is being deleted when a restore starts is not taken for empty (${runtime})`,
		LIMIT,
		async (t) => {
			const kite = await fixture(t, open, { mails: 3 });
			const older = await kite.backUp();
			await kite.run("UPDATE mailboxes SET disabled = 1");
			let started = false;
			kite.on.read = async (sql) => {
				// The purge has found the mailbox disabled and is about to list its mail.
				if (started || !/select "id", "raw_r2_key" from "messages"/i.test(sql)) return;
				started = true;
				await restoreUntil(kite, older, async () => {
					return !(await mailCount(kite)) && (await kite.DB.prepare("SELECT 1 FROM mailboxes").first());
				});
			};
			await kite.deliver({ kind: "mailbox.purge", mailboxId: "mailbox-a" });
			kite.on.read = undefined;
			assert.ok(started);
			assert.ok(await kite.DB.prepare("SELECT 1 FROM mailboxes").first(), "the restored mailbox is deleted");
			await kite.work({ end: Date.now() + 2 * HOUR });
			// In the restored data nobody deleted it.
			assert.deepEqual([(await jobOf(kite)).status, await mailCount(kite)], ["completed", 3]);
			assert.equal((await kite.keys("inbound/")).length, 3);
		},
	);

	test(
		`a mailbox is deleted later when the storage cannot say whether a restore runs (${runtime})`,
		LIMIT,
		async (t) => {
			const kite = await fixture(t, open, { mails: 3 });
			await kite.run("UPDATE mailboxes SET disabled = 1");
			let looks = 0;
			kite.on.get = async (key) => {
				// The queue's own look works; the one of the deletion does not.
				if (key === "system/backup-restore.json" && ++looks === 2) throw new Error("no answer");
			};
			await kite.deliver({ kind: "mailbox.purge", mailboxId: "mailbox-a" });
			assert.equal(await mailCount(kite), 3);
			kite.on.get = undefined;
			await kite.work({ end: Date.now() + HOUR });
			assert.equal(await mailCount(kite), 0);
			assert.equal(await kite.DB.prepare("SELECT 1 FROM mailboxes").first(), null);
		},
	);

	test(`files of mail deleted while a restore ends are kept when a row names them (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { mails: 2 });
		const { id } = await kite.DB.prepare("SELECT id FROM messages WHERE raw_r2_key = ?").bind(mailKey(0)).first();
		const body = `bodies/${id}.html`;
		await kite.files.put(body, "<p>Hello</p>");
		await kite.run("UPDATE messages SET html_body_key = ? WHERE id = ?", body, id);
		const older = await kite.backUp();
		await restoreHalfway(kite, older);
		let ended = false;
		kite.on.read = async (sql) => {
			if (ended || !/select distinct "raw_r2_key"/i.test(sql)) return;
			ended = true;
			// The references are read from the empty table; the restore is over before anything is deleted.
			queueMicrotask(() => {});
		};
		const get = kite.on.get;
		kite.on.get = async (key) => {
			if (!ended || key !== "system/backup-restore.json" || kite.on.busy) return;
			kite.on.busy = true;
			while (kite.queue.some(({ body }) => body.kind === "backup.restore")) {
				const next = kite.queue.findIndex(({ body }) => body.kind === "backup.restore");
				await kite.handle(kite.queue.splice(next, 1)[0].body);
			}
		};
		const row = { id, mailboxId: "mailbox-a", rawR2Key: mailKey(0), status: "trash" };
		await lib.permanentlyDeleteMessages(kite.env, lib.getDb(kite.env), "owner", [row], "empty");
		kite.on.read = undefined;
		kite.on.get = get;
		assert.equal((await jobOf(kite)).status, "completed");
		assert.equal(await mailCount(kite), 2);
		assert.equal((await kite.keys("inbound/")).length, 2, "a mail lost its original");
		assert.deepEqual(await kite.keys("bodies/"), [body], "a mail lost its text with markup");
		// Mail deleted right after a restore takes its files along at once.
		await lib.permanentlyDeleteMessages(kite.env, lib.getDb(kite.env), "owner", [row], "empty");
		assert.deepEqual(await kite.keys("inbound/"), [mailKey(1)]);
		assert.deepEqual(await kite.keys("bodies/"), []);
	});

	test(`Drive deletes nothing for good during a restore (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { mails: 1 });
		await kite.run("DELETE FROM drive_items");
		await trashFile(kite, "plan");
		await kite.files.put("drive/plan", "file");
		const older = await kite.backUp();
		const back = () => kite.DB.prepare("SELECT 1 FROM drive_items").first();
		await restoreUntil(kite, older, async () => !(await back()));
		await restoreUntilRest(kite, back);
		const user = { id: "owner", role: "admin" };
		const refused = { name: "Error", message: /being restored, so nothing was deleted/ };
		await assert.rejects(lib.deleteItemForever(kite.env, user, "plan"), refused);
		await assert.rejects(lib.bulkItems(kite.env, user, { ids: ["plan"], action: "delete" }), refused);
		assert.deepEqual(await kite.keys("drive/"), ["drive/plan"]);
		await kite.work({ end: Date.now() + 2 * HOUR });
		// At once: it is over.
		assert.equal((await lib.deleteItemForever(kite.env, user, "plan")).body.count, 1);
		assert.deepEqual(await kite.keys("drive/"), []);
	});

	test(`a nightly backup that a half done restore prevents is in the list as failed (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { mails: 1 });
		const older = await kite.backUp();
		await stopHalfway(kite, older);
		await lib.runScheduledDatabaseBackup(kite.env, new Date());
		const nightly = (await lib.listBackups(kite.env)).filter((backup) => backup.trigger === "scheduled");
		assert.deepEqual(
			nightly.map(({ status, error }) => [status, /restore/i.test(error)]),
			[["failed", true]],
		);
	});

	test(`a third backup adds to the list after another install's was half restored (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { mails: 2 });
		const file = await kite.backUp();
		const theirs = await (await kite.files.get((await kite.row(file)).r2_key)).text();
		for (const table of ["backups", "messages", "mailboxes", "domains", "users"])
			await kite.run(`DELETE FROM ${table}`);
		await kite.run(
			"INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('new', 'new@example.com', 'hash', 'New', 'admin', 1, 1)",
		);
		const third = await lib.createBackupRecord(kite.env, "manual", "new");
		await lib.runDatabaseBackup(kite.env, third);
		const since = await lib.createBackupRecord(kite.env, "manual", "new");
		await lib.runDatabaseBackup(kite.env, since);
		await kite.work();
		const { id } = await lib.startUploadedRestore(kite.env, new Blob([theirs]).stream(), "new");
		for (let steps = 0; !(await kite.DB.prepare("SELECT 1 FROM users WHERE id = 'owner'").first()); steps++) {
			assert.ok(steps < 150);
			await lib.processRestoreMessage(kite.env, kite.queue.shift().body, { chunkMs: 0 });
		}
		const { safety, source } = await jobOf(kite);
		await kite.files.delete(safety.r2Key);
		await kite.files.put(source.key, "x".repeat(theirs.length));
		await kite.work({ end: Date.now() + 2 * HOUR });
		assert.deepEqual([(await jobOf(kite)).id, (await jobOf(kite)).needsRecovery], [id, true]);
		assert.ok(await lib.startStoredRestore(kite.env, third, "new"));
		await kite.work({ end: Date.now() + 2 * HOUR });
		assert.equal((await jobOf(kite)).status, "completed");
		const listed = (await lib.listBackups(kite.env)).map((backup) => backup.id);
		for (const backup of [third, since]) assert.ok(listed.includes(backup), `${backup} is off the list`);
	});
}

/** Goes on with the restore until `there()` holds. */
async function restoreUntilRest(kite, there) {
	for (let steps = 0; !(await there()); steps++) {
		assert.ok(steps < 300, "the restore never got there");
		const next = kite.queue.findIndex(({ body }) => body.kind === "backup.restore");
		await lib.processRestoreMessage(kite.env, kite.queue.splice(next, 1)[0].body, { chunkMs: 0 });
	}
}

test("a nightly backup that a restart cut off during a restore is made after it", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite, { mails: 2 });
	const older = await kite.backUp();
	await kite.run(
		"INSERT INTO backups (id, status, `trigger`, created_at, started_at) VALUES ('night', 'running', 'scheduled', ?, ?)",
		seconds(Date.now()),
		seconds(Date.now()),
	);
	await restoreHalfway(kite, older);
	new lib.InProcessQueue("outbound", kite.DB.db).stop();
	assert.equal(lib.resumeInterruptedBackups(kite.DB.db, "outbound", new Date()), 1);
	const [{ body }] = kite.DB.db.prepare("SELECT body FROM node_queue_messages").all();
	kite.queue.push({ body: JSON.parse(body), due: Date.now() });
	await kite.work({ end: Date.now() + 2 * HOUR });
	assert.equal((await kite.row("night")).status, "completed");
	assert.equal(await mailCount(kite), 2);
});
