import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { getPlatformProxy } from "wrangler";
import { lib, MINUTE, START } from "./support/backup-outage.mjs";
import { root } from "./support/modules-bundle.mjs";

/**
 * A queue delivers at least once, so the message that starts a backup can come twice, also at the same moment. Each
 * test holds the exports at the write of their file and lets them go in a fixed order. They run on the database class
 * of the Node server and on D1 as wrangler runs it locally (its own process, in memory, no account).
 */
const migrations = join(root, "drizzle/migrations");
const scratch = mkdtempSync(join(tmpdir(), "kite-backup-double-"));
let platform;
after(async () => {
	await platform?.dispose();
	rmSync(scratch, { recursive: true, force: true });
});

async function openD1() {
	if (!platform) {
		const configPath = join(scratch, "wrangler.json");
		const d1 = { binding: "DB", database_name: "test", database_id: "test" };
		writeFileSync(configPath, JSON.stringify({ name: "test", compatibility_date: "2026-01-01", d1_databases: [d1] }));
		platform = await getPlatformProxy({ configPath, persist: false, envFiles: [], remoteBindings: false });
		const files = readdirSync(migrations).filter((name) => name.endsWith(".sql"));
		for (const name of files.sort()) {
			const statements = readFileSync(join(migrations, name), "utf8").split("--> statement-breakpoint");
			const { DB } = platform.env;
			await DB.batch(statements.filter((sql) => sql.trim()).map((sql) => DB.prepare(sql)));
		}
	}
	return platform.env.DB;
}

async function openSqlite(t) {
	const db = new lib.SqliteDatabase(":memory:");
	t.after(() => db.db.close());
	await lib.applyMigrations(db, migrations);
	return db;
}

const FILES = 3;
/** A delivery that exports where it should not waits at its file for ever. */
const LIMIT = { timeout: 90_000 };
/** D1 is one database for all tests; children go before their parents. */
const TABLES = ["backups", "messages", "mailboxes", "domains", "users"];

async function fixture(t, open, { includeObjects = true } = {}) {
	const DB = await open(t);
	t.mock.timers.enable({ apis: ["Date"], now: START });
	const files = new lib.FileBucket(mkdtempSync(join(scratch, "files-")));
	const queue = [];
	/** The writes of an export's file that wait, in the order they were asked for. */
	const exports = [];
	const bucket = new Proxy(files, {
		get(target, name) {
			const value = Reflect.get(target, name);
			// As in the file bucket of the server, whose small exports are one put.
			if (name !== "put") return typeof value === "function" ? value.bind(target) : value;
			return async (key, ...rest) => {
				if (key.startsWith("backups/database/"))
					await new Promise((resolve, reject) =>
						exports.push({ key, finish: resolve, fail: (error = new Error("no space")) => reject(error) }),
					);
				return target.put(key, ...rest);
			};
		},
	});
	const env = lib.withStorage({
		DB,
		BUCKET: bucket,
		OUTBOUND_QUEUE: {
			send: async (body, options) => void queue.push({ body, due: Date.now() + (options?.delaySeconds ?? 0) * 1000 }),
		},
	});
	lib.clearStorageConfigCache();
	const run = (sql, ...params) =>
		DB.prepare(sql)
			.bind(...params)
			.run();
	for (const table of TABLES) await run(`DELETE FROM ${table}`);
	await run(
		"INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('owner', 'owner@example.com', 'hash', 'Owner', 'admin', 1, 1)",
	);
	await run(
		"INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('domain-1', 'owner', 'example.com', 'zone-1', 'active', 1)",
	);
	await run(
		"INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mailbox-a', 'owner', 'domain-1', 'alex', 'personal', 1)",
	);
	for (let index = 0; index < FILES; index++) {
		const key = `inbound/${index}.eml`;
		await run(
			"INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, raw_r2_key, created_at) VALUES (?, 'owner', 'mailbox-a', 'inbound', 'a@outside.test', 'alex@example.com', 'Hi', 'Hello', 'received', ?, 1)",
			`msg-${index}`,
			key,
		);
		await files.put(key, `raw mail ${index}`);
	}
	await run(
		"UPDATE backup_settings SET include_objects = ?, enabled = 1, schedule_type = 'daily', retention_enabled = 0",
		includeObjects ? 1 : 0,
	);
	const row = (id) => DB.prepare("SELECT * FROM backups WHERE id = ?").bind(id).first();
	const id = await lib.createBackupRecord(env, "manual", "owner");
	/** One delivery of the start message; its outcome is kept, so a failure is no unhandled one. */
	const deliver = (waits) =>
		lib.runDatabaseBackup(env, id, waits).then(
			() => "ok",
			(error) => error.message,
		);
	/** Resolves once at least `count` exports wait at their file. */
	const writing = async (count) => {
		for (let turn = 0; turn < 400 && exports.length < count; turn++)
			await new Promise((resolve) => setTimeout(resolve, 5));
		assert.ok(exports.length >= count, `${exports.length} of ${count} exports`);
	};
	/** What the queue holds, delivered when it is due. */
	const work = async () => {
		while (queue.length) {
			queue.sort((a, b) => a.due - b.due);
			const { body, due } = queue.shift();
			t.mock.timers.setTime(Math.max(due, Date.now()));
			if (body.kind === "backup.run") await lib.runDatabaseBackup(env, body.backupId, body.waits);
			else await lib.processBackupObjectsMessage(env, body);
		}
	};
	const wait = (ms) => t.mock.timers.setTime(Date.now() + ms);
	const exported = async () => (await files.list({ prefix: "backups/database/" })).objects.map((object) => object.key);
	const whole = async () => {
		const backup = await row(id);
		const [listed] = await lib.listBackups(env);
		assert.deepEqual(
			[backup.status, backup.error, backup.objects_status, backup.objects_count, listed.completeness],
			["completed", null, "completed", FILES, "complete"],
		);
		assert.deepEqual(await exported(), [backup.r2_key], "one file, and the row names it");
	};
	return { env, id, run, row, queue, exports, deliver, writing, work, wait, exported, whole };
}

for (const [runtime, open] of [
	["node", openSqlite],
	["D1", openD1],
]) {
	test(
		`two deliveries at once: one exports, the other comes back later and finds it done (${runtime})`,
		LIMIT,
		async (t) => {
			const kite = await fixture(t, open);
			const both = [kite.deliver(), kite.deliver()];
			await kite.writing(1);
			await Promise.race(both);
			assert.equal(kite.exports.length, 1);
			assert.deepEqual(
				kite.queue.map(({ body }) => body),
				[{ kind: "backup.run", backupId: kite.id, waits: 1 }],
			);
			kite.exports[0].finish();
			assert.deepEqual(await Promise.all(both), ["ok", "ok"]);
			await kite.work();
			await kite.whole();
		},
	);

	test(
		`one of two deliveries fails: the backup is not left complete without its mail files (${runtime})`,
		LIMIT,
		async (t) => {
			const kite = await fixture(t, open);
			const both = [kite.deliver(), kite.deliver()];
			await kite.writing(1);
			// Where both export (as before the claim), the other one finishes after the failure.
			await new Promise((resolve) => setTimeout(resolve, 50));
			kite.exports[0].fail();
			// Time for that failure to reach the row, before a second export would finish.
			await Promise.race([Promise.all(both), new Promise((resolve) => setTimeout(resolve, 200))]);
			kite.exports[1]?.finish();
			assert.deepEqual((await Promise.all(both)).sort(), ["no space", "ok"]);
			const failed = await kite.row(kite.id);
			if (failed.status === "completed") assert.notEqual(failed.objects_status, null, "the mail files are forgotten");
			assert.deepEqual([failed.status, failed.error, failed.objects_status], ["failed", "no space", null]);
			// The queue delivers the failed message again.
			const again = kite.deliver();
			await kite.writing(2);
			kite.exports[1].finish();
			assert.equal(await again, "ok");
			await kite.work();
			await kite.whole();
		},
	);

	test(
		`a delivery that lost its backup changes nothing, whether it fails or finishes (${runtime})`,
		LIMIT,
		async (t) => {
			for (const outcome of ["fails first", "fails last", "finishes first", "finishes last"])
				await t.test(outcome, async (t) => {
					const kite = await fixture(t, open);
					const slow = kite.deliver();
					await kite.writing(1);
					kite.wait(16 * MINUTE);
					const second = kite.deliver();
					await kite.writing(2);
					const endSlow = async () => {
						if (outcome.startsWith("fails")) kite.exports[0].fail();
						else kite.exports[0].finish();
						assert.equal(await slow, outcome.startsWith("fails") ? "no space" : "ok");
					};
					if (outcome.endsWith("first")) {
						await endSlow();
						const held = await kite.row(kite.id);
						assert.deepEqual([held.status, held.error, held.r2_key], ["running", null, null]);
					}
					kite.exports[1].finish();
					assert.equal(await second, "ok");
					const done = await kite.row(kite.id);
					assert.deepEqual([done.status, done.r2_key], ["completed", kite.exports[1].key]);
					if (outcome.endsWith("last")) {
						await endSlow();
						assert.deepEqual(await kite.row(kite.id), done);
					}
					await kite.work();
					await kite.whole();
				});
		},
	);

	test(
		`a delivery that dies: a later one takes over, and the check ends a backup nobody finishes (${runtime})`,
		LIMIT,
		async (t) => {
			const kite = await fixture(t, open);
			// Its promise never ends, as when the worker is stopped.
			void kite.deliver();
			await kite.writing(1);
			assert.equal(await kite.deliver(), "ok", "the message delivered again waits");
			const [message] = kite.queue.splice(0);
			assert.ok(message.due > Date.now() + 14 * MINUTE);
			kite.wait(message.due - Date.now());
			void kite.deliver(message.body.waits);
			await kite.writing(2);
			assert.equal((await kite.row(kite.id)).status, "running");
			// That one dies as well, and so does the next: then the message does not come back any more.
			await kite.deliver(message.body.waits);
			const [last] = kite.queue.splice(0);
			kite.wait(last.due - Date.now());
			void kite.deliver(last.body.waits);
			await kite.writing(3);
			await kite.deliver(last.body.waits);
			assert.deepEqual(kite.queue, []);
			kite.wait(29 * MINUTE);
			assert.equal(await lib.failStaleBackups(kite.env), 0);
			kite.wait(2 * MINUTE);
			assert.equal(await lib.failStaleBackups(kite.env), 1);
			const given = await kite.row(kite.id);
			assert.deepEqual([given.status, given.objects_status], ["failed", null]);
			// The last one was only slow: its export is good, and nobody took it over.
			kite.exports[2].finish();
			for (let turn = 0; turn < 400 && !kite.queue.length; turn++)
				await new Promise((resolve) => setTimeout(resolve, 5));
			await kite.work();
			await kite.whole();
		},
	);

	test(`a message that comes again long after the backup is complete does nothing (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const first = kite.deliver();
		await kite.writing(1);
		kite.exports[0].finish();
		await first;
		await kite.work();
		const done = await kite.row(kite.id);
		kite.wait(3 * 24 * 60 * MINUTE);
		assert.equal(await kite.deliver(), "ok");
		assert.equal(await lib.failStaleBackups(kite.env), 0);
		assert.deepEqual([kite.exports.length, kite.queue.length], [1, 0]);
		assert.deepEqual(await kite.row(kite.id), done);
		// Nor for a deleted one.
		await lib.deleteBackup(kite.env, kite.id);
		assert.equal(await kite.deliver(), "ok");
		assert.equal(kite.exports.length, 1);
	});

	test(`a backup deleted while it was exported leaves no file behind (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		const slow = kite.deliver();
		await kite.writing(1);
		kite.wait(31 * MINUTE);
		assert.equal(await lib.deleteBackup(kite.env, kite.id), true);
		kite.exports[0].finish();
		assert.equal(await slow, "ok");
		assert.deepEqual(await kite.exported(), []);
		assert.deepEqual(kite.queue, []);
	});

	test(`the nightly trigger that fires twice at once makes one backup (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open, { includeObjects: false });
		const both = [1, 2].map(() => lib.runScheduledDatabaseBackup(kite.env, new Date()));
		await kite.writing(1);
		await new Promise((resolve) => setTimeout(resolve, 50));
		for (const held of kite.exports) held.finish();
		await Promise.all(both);
		const { results } = await kite.run("SELECT status, objects_status FROM backups WHERE `trigger` = 'scheduled'");
		assert.deepEqual(results, [{ status: "completed", objects_status: null }]);
	});

	test(`a copy of the mail files that starts nothing is not passed over (${runtime})`, LIMIT, async (t) => {
		const kite = await fixture(t, open);
		// An older release that runs beside this one during a deploy may still take the mark away.
		await kite.run(
			"CREATE TRIGGER forget AFTER UPDATE OF status ON backups WHEN new.objects_status = 'pending' BEGIN UPDATE backups SET objects_status = NULL WHERE id = new.id; END",
		);
		t.after(() => kite.run("DROP TRIGGER forget").catch(() => undefined));
		const one = kite.deliver();
		await kite.writing(1);
		kite.exports[0].finish();
		assert.equal(await one, "ok");
		const [listed] = await lib.listBackups(kite.env);
		assert.deepEqual([listed.status, listed.objectsStatus, listed.completeness], ["completed", "failed", "incomplete"]);
		await kite.run("DROP TRIGGER forget");
		assert.equal(await lib.retryBackupObjectsCopy(kite.env, kite.id), true);
		await kite.work();
		await kite.whole();
	});
}
