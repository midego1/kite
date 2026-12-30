import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { DELIVERIES, HOUR, lib, START } from "./backup-outage.mjs";

/**
 * A server with some mail, its files on disk and a queue that the test hands over, on a database the test opens
 * (`backup-databases.mjs`). A delivery can be stopped halfway, as a worker that dies.
 */
const scratch = mkdtempSync(join(tmpdir(), "kite-backup-server-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

export const LIMIT = { timeout: 90_000 };
/** Three steps of the walk. */
export const MAILS = 45;
/** Children go before their parents. */
const TABLES = ["backups", "messages", "mailboxes", "domains", "users"];
export const mailKey = (index) => `inbound/${String(index).padStart(2, "0")}.eml`;
const never = new Promise(() => {});
export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** `runtime` "node" for what only a self-hosted server does; `clock` for one that `slow-line.mjs` puts forward. */
export async function fixture(t, open, { mails = MAILS, runtime, clock = false } = {}) {
	const DB = await open(t);
	t.mock.timers.enable({ apis: clock ? ["Date", "setTimeout", "setInterval"] : ["Date"], now: START });
	const files = new lib.FileBucket(mkdtempSync(join(scratch, "files-")));
	const queue = [];
	/** `on[method](key, value)`, awaited before the storage does what it is asked. */
	const on = {};
	/** `answer[method](result, key)`: what the storage gives instead. */
	const answer = {};
	const bucket = new Proxy(files, {
		get(target, name) {
			const value = Reflect.get(target, name);
			if (typeof value !== "function") return value;
			return async (...args) => {
				await on[name]?.(...args);
				const result = await value.apply(target, args);
				return (await answer[name]?.(result, ...args)) ?? result;
			};
		},
	});
	const send = async (body, options) => {
		await on.send?.(body);
		queue.push({ body: structuredClone(body), due: Date.now() + (options?.delaySeconds ?? 0) * 1000 });
	};
	/** `on.read(sql)`, awaited before the database answers a query for rows. */
	const statements = new WeakMap();
	const read = (statement, sql) => {
		const asked = new Proxy(statement, {
			get(target, name) {
				if (name === "bind") return (...params) => read(target.bind(...params), sql);
				const value = Reflect.get(target, name);
				if (typeof value !== "function") return value;
				return async (...args) => {
					await on.read?.(sql);
					return value.apply(target, args);
				};
			},
		});
		statements.set(asked, statement);
		return asked;
	};
	const database = new Proxy(DB, {
		get(target, name) {
			if (name === "prepare" && on.read) return (sql) => read(target.prepare(sql), sql);
			if (name === "batch") return (batch) => target.batch(batch.map((asked) => statements.get(asked) ?? asked));
			const value = Reflect.get(target, name);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const env = lib.withStorage({
		DB: database,
		BUCKET: bucket,
		OUTBOUND_QUEUE: { send },
		INBOUND_QUEUE: { send },
		KITE_RUNTIME: runtime,
	});
	lib.clearStorageConfigCache();
	const run = (sql, ...params) =>
		DB.prepare(sql)
			.bind(...params)
			.run();
	// A test before this one, on the same database, may have stopped in the middle of a restore.
	await run("DROP TRIGGER IF EXISTS keep");
	await run("INSERT OR IGNORE INTO backup_settings (id, updated_at) VALUES ('default', 1)");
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
	/** What the queue gave up on: a message is tried four times, ten seconds apart, and then dropped. */
	const dropped = [];
	/** Whether the queue will not deliver this message again. */
	const lastOf = ({ tries = 1 }) => ({ final: tries >= DELIVERIES });
	/** After a delivery that was stopped. On a self-hosted server that does not count: the process was. */
	const again = ({ body, tries = 1 }) => {
		if (runtime === "node") queue.push({ body, tries, due: Date.now() + 10_000 });
		else if (tries >= DELIVERIES) dropped.push(body);
		else queue.push({ body: structuredClone(body), tries: tries + 1, due: Date.now() + 10_000 });
	};
	const receiveQueued = async (body, tries = 1) => {
		try {
			await lib.runInboundQueueMessage(env, body, { final: tries === DELIVERIES });
		} catch {
			if (tries === DELIVERIES) return dropped.push(body);
			t.mock.timers.setTime(Date.now() + 10_000);
			await receiveQueued(body, tries + 1);
		}
	};
	const isInbound = (body) => "rawR2Key" in body || body.kind === "inbound.provider_notice";
	const handle = (body, delivery = { final: false }) => {
		if (isInbound(body)) return receiveQueued(body);
		if (body.kind === "backup.run") return lib.processBackupRunMessage(env, body);
		if (body.kind === "backup.restore") return lib.processRestoreMessage(env, body);
		if (body.kind === "mail.delete_objects") return lib.runDeleteObjectsMessage(env, body, delivery);
		if (body.kind === "mailbox.purge") return lib.processMailboxPurge(env, body);
		return lib.processBackupObjectsMessage(env, body, delivery);
	};
	/** One delivery: "died" when a hook stopped it, else once it is over. */
	const deliver = (body, delivery) => {
		const died = new Promise((resolve) => (die = () => resolve("died")));
		return Promise.race([handle(body, delivery).then(() => "ok"), died]);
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
			const message = queue.shift();
			t.mock.timers.setTime(Math.max(message.due, Date.now()));
			await lib.failStaleBackups(env);
			if ((await deliver(message.body, lastOf(message))) === "ok") continue;
			deaths++;
			again(message);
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
		...{
			DB,
			env,
			files,
			queue,
			on,
			answer,
			mails,
			run,
			dies,
			deliver,
			handle,
			once,
			work,
			dropped,
			lastOf,
			again,
			wait,
			row,
			cursor,
			listed,
			backUp,
			keys,
		},
		...{ restoresAll, whole, until, receive },
	};
}

export const partKey = /^backups\/objects\/[^/]+\/manifest\/(\d+)[^/]*\.json$/;
export const isCopyOf = (index) => (key) =>
	key.startsWith("backups/objects/") && key.endsWith(`/files/${mailKey(index)}`);

/**
 * A copy whose second step stands still where `blocks(key)` says, in the first delivery alone. `late()` lets it go and
 * waits for it to end.
 */
export async function slowStep(kite, blocks) {
	const id = await kite.backUp({ copied: false });
	assert.equal(await kite.once(), "ok");
	assert.equal(kite.queue[0].body.step, 2);
	return { id, ...(await holdStep(kite, blocks)) };
}

/** The same for the step the queue holds. */
export async function holdStep(kite, blocks) {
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

export const RESTORE_JOB = "system/backup-restore.json";
/** Same size, no backup any more: a restore that reads it rolls back. */
export const spoil = async (kite, id) => {
	const { r2_key: key, size } = await kite.row(id);
	await kite.files.put(key, "x".repeat(size));
};

/** How many mails the database has. */
export const mailCount = async (kite) => (await kite.DB.prepare("SELECT count(*) AS n FROM messages").first()).n;

/** Starts to restore the database from a backup and stops where only the first tables are back; the queue has the rest. */
export async function restoreHalfway(kite, id) {
	await restoreUntil(kite, id, async () => {
		return !(await mailCount(kite)) && (await kite.DB.prepare("SELECT 1 FROM users").first());
	});
}

/** The same, stopping where `there()` holds. */
export async function restoreUntil(kite, id, there) {
	assert.ok(await lib.startStoredRestore(kite.env, id, "owner"));
	for (let steps = 0; !(await there()); steps++) {
		assert.ok(steps < 150, "the restore never got there");
		const next = kite.queue.findIndex(({ body }) => body.kind === "backup.restore");
		const [{ body }] = kite.queue.splice(next, 1);
		await lib.processRestoreMessage(kite.env, body, { chunkMs: 0 });
	}
}

/**
 * Restores the database from a backup, and does `during` while only the first tables are back. With `fails` the
 * restore cannot read on after that, so it puts everything back.
 */
export async function restoreDatabase(kite, id, { during, fails = false }) {
	await restoreHalfway(kite, id);
	await during();
	if (fails) await spoil(kite, id);
	await kite.work({ end: Date.now() + 2 * HOUR });
	const { job } = await lib.readRestoreJob(kite.env.BUCKET);
	assert.deepEqual([job.status, job.needsRecovery], [fails ? "rolled_back" : "completed", false]);
	return job;
}

/** The late step ends, and what the queue has for now besides the restore is delivered. */
export async function lateAndNow(kite, slow) {
	await slow.late();
	const due = kite.queue.splice(0);
	for (const message of due) {
		if (message.due <= Date.now() && message.body.kind !== "backup.restore") await kite.deliver(message.body);
		else kite.queue.push(message);
	}
}
