import assert from "node:assert/strict";
import test from "node:test";
import { DAY, FILES, lib, MAILS, MINUTE, outageFixture, rawKey, START } from "./support/backup-outage.mjs";

const always = () => true;
const never = () => false;
const encode = (text) => new TextEncoder().encode(text);
const text = (bytes) => new TextDecoder().decode(bytes);
const totals = (row) => [row.objects_status, row.objects_count, row.objects_failed, row.objects_missing];

/** The JSON files of a backup's manifest in the Backups store. */
function manifestFiles(stores, id) {
	const keyOf = (name) => {
		const [first] = [...stores.backups.keys()].filter((key) => key.includes(`-${id}/files/`));
		return `${first.slice(0, first.indexOf("/files/"))}/${name}`;
	};
	const partName = (number) => `manifest/${String(number).padStart(6, "0")}.json`;
	return {
		read: (name) => JSON.parse(text(stores.backups.get(keyOf(name)))),
		writeText: (name, value) => stores.backups.set(keyOf(name), encode(value)),
		part: partName,
		/** Every file the manifest names as copied. */
		named() {
			const { parts } = this.read("manifest.json");
			return Array.from({ length: parts }, (_, index) => this.read(partName(index + 1))).flatMap((part) =>
				part.objects.map((object) => object.key),
			);
		},
	};
}

const EXTERNAL = "external/xac-1/1/7.eml";
function addSyncedMail({ db, stores, files }) {
	db.db
		.prepare(
			"INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, raw_r2_key, created_at) VALUES ('msg-ext', 'owner', 'mailbox-a', 'inbound', 'a@outside.test', 'alex@example.com', 'Synced', 'Hello', 'received', ?, 1)",
		)
		.run(EXTERNAL);
	assert.ok(stores);
	return files.put(EXTERNAL, "synced mail");
}

test("mail of a connected account stays in the manifest when a pass writes its part again", async (t) => {
	const fixture = await outageFixture(t);
	const { failing, stores, row, listed, backUp, alerts } = fixture;
	await addSyncedMail(fixture);
	// It fails once, so the second pass writes the part that also names the synced message.
	failing.mail = (key) => key === rawKey(4) && Date.now() < START + MINUTE;
	const id = await backUp();
	assert.deepEqual(totals(row(id)), ["completed", FILES + 1, 0, 0]);
	assert.equal((await listed(id)).completeness, "complete");
	assert.deepEqual(await alerts(), []);
	assert.ok(manifestFiles(stores, id).named().includes(EXTERNAL));
});

test("a restore brings mail of a connected account back, also while the Mail store is out of reach", async (t) => {
	for (const away of [false, true]) {
		await t.test(away ? "out of reach" : "in reach", async (t) => {
			const fixture = await outageFixture(t);
			const { env, files, down, row, backUp, work } = fixture;
			await addSyncedMail(fixture);
			const id = await backUp();
			await files.delete(EXTERNAL);
			if (away) down.mail = always;
			lib.clearStorageConfigCache();
			assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
			await work();
			const result = JSON.parse(row(id).objects_restore);
			assert.deepEqual([result.restored, result.failed], [1, 0]);
			assert.equal(await (await files.get(EXTERNAL)).text(), "synced mail");
		});
	}
});

test("a store that answers errors is not passed over: nothing is written in front of the original in it", async (t) => {
	const { env, db, stores, files, row, backUp, work } = await outageFixture(t);
	const id = await backUp();
	// Mail moved to a new store; the originals, newer than the backup, are still in the default one.
	stores.mail.clear();
	for (let index = 0; index < MAILS; index++) await files.put(rawKey(index), "newer original");
	const head = t.mock.method(files, "head", async () => {
		throw new Error("internal error");
	});
	assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
	await work();
	let result = JSON.parse(row(id).objects_restore);
	assert.deepEqual([result.restored, result.failed], [0, FILES]);
	assert.deepEqual([...stores.mail.keys()], []);
	head.mock.restore();

	// The database cannot say whether a file was moved to a cold store.
	for (let index = 0; index < MAILS; index++) await files.delete(rawKey(index));
	const prepare = db.prepare.bind(db);
	const locations = t.mock.method(db, "prepare", (sql) => {
		if (/object_locations/.test(sql)) throw new Error("D1_ERROR: network connection lost");
		return prepare(sql);
	});
	assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
	await work();
	locations.mock.restore();
	result = JSON.parse(row(id).objects_restore);
	assert.deepEqual([result.restored, result.failed], [0, FILES]);
	assert.deepEqual([...stores.mail.keys()], []);
});

test("the Backups store goes while a pass copies: the part is not settled until it can be written there", async (t) => {
	const { env, stores, down, failing, files, row, listed, backUp, work } = await outageFixture(t);
	const last = `bodies/msg-00.html`;
	failing.mail = (key) => key === last;
	const id = await backUp(START + MINUTE);
	assert.deepEqual(totals(row(id)), ["copying", FILES - 1, 1, 0]);
	failing.mail = never;
	// The upload of the last file takes 40 seconds, and the store's name no longer resolves after it.
	const fetched = globalThis.fetch;
	let gone = 0;
	t.mock.method(globalThis, "fetch", async (input, init) => {
		const response = await fetched(input, init);
		if (init?.method === "PUT" && String(input.url ?? input).includes(last) && !gone) {
			gone = Date.now();
			down.backups = (now) => now < gone + 8 * MINUTE;
			t.mock.timers.setTime(gone + 40_000);
		}
		return response;
	});
	await work();
	assert.ok(gone, "the last file was uploaded");
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal((await listed(id)).completeness, "complete");
	const manifest = manifestFiles(stores, id);
	assert.equal(manifest.named().length, FILES, "the list says the same as the row");
	assert.equal((await files.list({ prefix: "backups/objects/" })).objects.length, 0, "nothing fell back elsewhere");
	stores.mail.clear();
	lib.clearStorageConfigCache();
	assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
	await work();
	assert.equal(JSON.parse(row(id).objects_restore).restored, FILES);
});

test("the Backups store stays away during a pass: the backup says incomplete, and a restore still finds the copy", async (t) => {
	const { env, stores, down, failing, row, listed, backUp, work, setTime } = await outageFixture(t);
	failing.mail = (key) => key === rawKey(4);
	const id = await backUp(START + MINUTE);
	failing.mail = never;
	const fetched = globalThis.fetch;
	t.mock.method(globalThis, "fetch", async (input, init) => {
		const response = await fetched(input, init);
		if (init?.method === "PUT" && String(input.url ?? input).includes(`/files/${rawKey(4)}`)) {
			down.backups = always;
			t.mock.timers.setTime(Date.now() + 40_000);
		}
		return response;
	});
	await work();
	assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
	assert.equal((await listed(id)).completeness, "incomplete");
	down.backups = never;
	setTime(Date.now() + MINUTE);
	stores.mail.clear();
	assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
	await work();
	assert.deepEqual(JSON.parse(row(id).objects_restore).restored, FILES, "the last file was copied, only not listed");
});

test("a whole first copy while the Backups store is away still makes a full backup", async (t) => {
	const { down, row, listed, backUp } = await outageFixture(t);
	down.backups = always;
	const id = await backUp();
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal((await listed(id)).completeness, "complete");
});

/**
 * One step as the release before this one ran it: it keeps every key of the cursor it does not know, and writes a
 * file down as missing when its storage is out of reach.
 */
function olderStep({ db, row, queue }, id, { missing = 0, status = "copying" }) {
	const { leaseUntil: _lease, ...run } = JSON.parse(row(id).objects_cursor);
	const next = { ...run, step: run.step + 1, missing: run.missing + missing };
	db.db
		.prepare("UPDATE backups SET objects_cursor = ?, objects_status = ?, objects_missing = ? WHERE id = ?")
		.run(JSON.stringify(next), status, next.missing, id);
	queue.length = 0;
	return next;
}

test("a step by an older release takes the mark away: such a backup is never taken for complete", async (t) => {
	const fixture = await outageFixture(t);
	const { env, queue, down, row, listed, backUp, work, setTime } = fixture;
	const good = await backUp();
	setTime(START + DAY);
	const id = await lib.createBackupRecord(env, "manual", "owner");
	await lib.runDatabaseBackup(env, id);
	await lib.processBackupObjectsMessage(env, queue.shift().body);
	const copied = row(id).objects_count;
	assert.ok(copied > 0 && copied < FILES);
	olderStep(fixture, id, { missing: FILES - copied, status: "completed" });
	assert.equal((await listed(id)).completeness, "unknown");
	setTime(START + 20 * DAY);
	await lib.deleteExpiredBackups(env);
	assert.equal((await listed(good))?.kept, "complete", "it does not take the place of the last good one");
	assert.equal(down.mail(), false);
	// The older release wrote no parts here, so Retry has to find the rest in the database.
	assert.equal(await lib.retryBackupObjectsCopy(env, id), true);
	await work();
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal((await listed(id)).completeness, "complete");
});

test("an older release in between: the copy goes on, and looks again for what that one did not find", async (t) => {
	const fixture = await outageFixture(t);
	const { env, stores, queue, row, listed, work } = fixture;
	const id = await lib.createBackupRecord(env, "manual", "owner");
	await lib.runDatabaseBackup(env, id);
	const step = async () => lib.processBackupObjectsMessage(env, queue.shift().body);
	await step();
	await step();
	const run = JSON.parse(row(id).objects_cursor);
	// Its last part again, as the older release writes it when the files are out of reach.
	const files = [...stores.backups.keys()].find((key) => key.endsWith("/manifest/000002.json"));
	const part = JSON.parse(text(stores.backups.get(files)));
	const missing = part.objects.splice(0, 5).map((object) => object.key);
	stores.backups.set(files, encode(JSON.stringify({ ...part, missing, unreachable: undefined })));
	const next = { ...run, count: run.count - 5, missing: 5, step: run.step + 1 };
	fixture.db.db.prepare("UPDATE backups SET objects_cursor = ? WHERE id = ?").run(JSON.stringify(next), id);
	queue.splice(0, Infinity, { body: { kind: "backup.objects.copy", backupId: id, step: next.step }, due: Date.now() });
	await work();
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal((await listed(id)).completeness, "complete");
});

test("Retry gets past a damaged part, and loses nothing that a readable part names", async (t) => {
	const { env, db, stores, failing, row, listed, backUp, work } = await outageFixture(t);
	failing.mail = (key) => key === rawKey(44);
	const id = await backUp();
	assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
	const manifest = manifestFiles(stores, id);
	const first = manifest.read(manifest.part(1));
	assert.ok(first.objects.some((object) => object.key === rawKey(3)));
	const second = manifest.read(manifest.part(2)).objects[0].key;
	manifest.writeText(manifest.part(1), JSON.stringify(first).slice(0, 100));
	// Mail deleted since the backup, with its file: only the backup still has it, and only its list names it.
	db.db.prepare("DELETE FROM messages WHERE raw_r2_key = ?").run(second);
	stores.mail.delete(second);
	failing.mail = never;
	assert.equal(await lib.retryBackupObjectsCopy(env, id), true);
	await work();
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal((await listed(id)).completeness, "complete");
	const named = manifestFiles(stores, id).named();
	assert.equal(named.length, FILES, "each file is named once");
	assert.equal(new Set(named).size, FILES);
	assert.ok(named.includes(second), "the deleted mail is still in the backup's list");

	stores.mail.clear();
	assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
	await work();
	const result = JSON.parse(row(id).objects_restore);
	assert.deepEqual([result.restored, result.failed, result.absent], [FILES, 0, 0]);
});

test("a damaged part while Mail is out of reach: what the backup already holds still counts", async (t) => {
	const { env, stores, down, failing, row, backUp, work } = await outageFixture(t);
	failing.mail = (key) => key === rawKey(44);
	const id = await backUp();
	const manifest = manifestFiles(stores, id);
	manifest.writeText(manifest.part(1), "{");
	failing.mail = never;
	down.mail = always;
	lib.clearStorageConfigCache();
	assert.equal(await lib.retryBackupObjectsCopy(env, id), true);
	await work();
	assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
	assert.equal(manifest.named().length, FILES - 1);
});

test("a Backups store that refuses every write ends the copy, and the page says so", async (t) => {
	const { env, queue, failing, row, listed, backUp, alerts, work } = await outageFixture(t);
	failing.backups = (key, method) => method === "PUT" && key.includes("/objects/");
	const id = await backUp();
	assert.equal(queue.length, 0);
	assert.ok(Date.now() - START <= 60 * MINUTE, "it does not go on for ever");
	assert.equal(row(id).status, "completed", "the database part is usable");
	assert.equal(row(id).objects_status, "failed");
	assert.match(row(id).error, /could not be written/);
	assert.equal((await listed(id)).completeness, "incomplete");
	assert.deepEqual(
		(await alerts()).map((alert) => alert.rule),
		["backup_incomplete"],
	);
	failing.backups = never;
	assert.equal(await lib.retryBackupObjectsCopy(env, id), true);
	await work();
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal(row(id).error, null);
});

test("a damaged part in a store that refuses writes leaves the backup as it was, so it can still be restored", async (t) => {
	const { env, stores, failing, row, backUp, work } = await outageFixture(t);
	failing.mail = (key) => key === rawKey(44);
	const id = await backUp();
	const manifest = manifestFiles(stores, id);
	manifest.writeText(manifest.part(1), "{");
	failing.backups = (_key, method) => method === "PUT";
	assert.equal(await lib.retryBackupObjectsCopy(env, id), true);
	await work();
	assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
	failing.mail = never;
	failing.backups = never;
	assert.equal(await lib.retryBackupObjectsCopy(env, id), true, "and tried again later");
	await work();
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal(manifest.named().length, FILES);
});

test("a damaged part that alone named files of deleted mail: with no checksum to go by, the backup never says it is complete", async (t) => {
	const { env, db, stores, failing, row, listed, backUp, work } = await outageFixture(t);
	failing.mail = (key) => key === rawKey(44);
	const id = await backUp();
	const manifest = manifestFiles(stores, id);
	const lost = manifest.read(manifest.part(1)).objects[0].key;
	manifest.writeText(manifest.part(1), "{");
	db.db.prepare("DELETE FROM messages WHERE raw_r2_key = ?").run(lost);
	stores.mail.delete(lost);
	failing.mail = never;
	for (let retry = 0; retry < 2; retry++) {
		assert.equal(await lib.retryBackupObjectsCopy(env, id), true);
		await work();
		assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
		assert.equal((await listed(id)).completeness, "incomplete");
	}
});

test("a restore between two tries to make the list again: it brings everything back, and Retry still settles it", async (t) => {
	const { env, stores, failing, row, listed, backUp, work } = await outageFixture(t);
	failing.mail = (key) => key === rawKey(44);
	const id = await backUp();
	const manifest = manifestFiles(stores, id);
	manifest.writeText(manifest.part(1), "{");
	// The new parts are written; the store refuses to change the old ones.
	failing.backups = (key, method) => method === "PUT" && /manifest\/00000[1-5]\.json$/.test(key);
	assert.equal(await lib.retryBackupObjectsCopy(env, id), true);
	await work();
	assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
	const originals = new Map(stores.mail);
	stores.mail.clear();
	assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
	await work();
	assert.equal(JSON.parse(row(id).objects_restore).restored, FILES - 1, "the new parts name what the damaged one did");
	assert.equal((await listed(id)).completeness, "incomplete");
	for (const [key, value] of originals) stores.mail.set(key, value);
	failing.mail = never;
	failing.backups = never;
	assert.equal(await lib.retryBackupObjectsCopy(env, id), true);
	await work();
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal(new Set(manifest.named()).size, FILES);
	assert.equal(manifest.named().length, FILES, "each file is named once");
});
