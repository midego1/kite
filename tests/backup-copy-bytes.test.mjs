import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { FILES, lib, md5, MINUTE, outageFixture, rawKey, START } from "./support/backup-outage.mjs";

/** What the bytes of a copy say while it is made and while it is put back: never less than what is known of them. */

const FILE = rawKey(7);
const GOOD = "raw mail 7";
/** Of the same length. */
const WRONG = "raw mail X";
const never = () => false;
const encode = (value) => new TextEncoder().encode(value);
const text = (bytes) => new TextDecoder().decode(bytes);
const totals = (row) => [row.objects_status, row.objects_count, row.objects_failed, row.objects_missing];
/** An ETag that tells nothing of the bytes and does not look as if it did. */
const inParts = (bytes) => `${md5(bytes)}-1`;
/** 32 hex characters that are no hash of the content, from a store that does not say so. */
const opaque = (bytes) => md5(`not the bytes ${text(bytes)}`);
const isCopy = (key) => key.endsWith(`/files/${FILE}`);

async function bytesFixture(t, { mail = md5, backups = md5 } = {}) {
	const fixture = await outageFixture(t);
	const { env, db, row, work, etags, setTime } = fixture;
	etags.mail = mail;
	etags.backups = backups;
	const retry = async (id) => {
		lib.clearStorageConfigCache();
		assert.equal(await lib.retryBackupObjectsCopy(env, id), true);
		await work();
	};
	const restore = async (id) => {
		lib.clearStorageConfigCache();
		assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
		await work();
		return JSON.parse(row(id).objects_restore);
	};
	const copyOf = (id) => `${row(id).objects_prefix}files/${FILE}`;
	/** A first copy whose first step is killed when its files are written and its position is not. */
	const killedBackup = async () => {
		const id = await lib.createBackupRecord(env, "manual", "owner");
		await lib.runDatabaseBackup(env, id);
		const prepare = db.prepare.bind(db);
		const mock = t.mock.method(db, "prepare", (sql) => {
			if (
				/UPDATE backups SET objects_cursor = \?, objects_status = \?/.test(sql) &&
				fixture.stores.backups.has(copyOf(id))
			)
				throw new Error("killed");
			return prepare(sql);
		});
		await assert.rejects(work(), /killed/);
		mock.mock.restore();
		return id;
	};
	/** The step that was killed runs again once its lease is over. */
	const runAgain = async (id, end) => {
		setTime(Date.now() + 11 * MINUTE);
		await lib.processBackupObjectsMessage(env, { kind: "backup.objects.copy", backupId: id, step: 1 });
		await work(end);
	};
	return { ...fixture, retry, restore, copyOf, killedBackup, runAgain };
}

test("a killed first copy: while the mail store gives wrong bytes the good copy stays, and counts once it can be compared", async (t) => {
	const fixture = await bytesFixture(t, { mail: inParts });
	const { stores, originals, row, listed, work, copyOf, killedBackup, runAgain } = fixture;
	const id = await killedBackup();
	stores.mail.set(FILE, encode(WRONG));
	await runAgain(id, Date.now() + 12 * MINUTE);
	assert.equal(text(stores.backups.get(copyOf(id))), GOOD, "nothing shows that the original is right");
	stores.mail.set(FILE, originals.get(FILE));
	await work();
	assert.equal(text(stores.backups.get(copyOf(id))), GOOD);
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal((await listed(id)).completeness, "complete");
});

test("a killed first copy whose original changed meanwhile: the copy stays, not checked", async (t) => {
	const fixture = await bytesFixture(t, { mail: inParts });
	const { stores, row, listed, copyOf, killedBackup, runAgain } = fixture;
	const id = await killedBackup();
	stores.mail.set(FILE, encode(WRONG));
	await runAgain(id);
	assert.equal(text(stores.backups.get(copyOf(id))), GOOD);
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	const view = await listed(id);
	assert.deepEqual([view.completeness, view.objectsUnchecked], ["unknown", 1]);
});

test("a damaged copy that a killed first copy left: made again when its checksum shows that the original is right", async (t) => {
	for (const [name, mail, expected] of [
		["the store of the original tells a checksum", md5, [GOOD, "complete", 0]],
		["it tells none: not checked", inParts, ["XXXXXXXXXX", "unknown", 1]],
	])
		await t.test(name, async (t) => {
			const fixture = await bytesFixture(t, { mail, backups: inParts });
			const { stores, altering, failing, listed, copyOf, killedBackup, runAgain } = fixture;
			// Neither store sees it: the ETag tells nothing, and the bytes are altered on their way.
			altering.backups = isCopy;
			failing.backups = (_key, method) => method === "DELETE";
			const id = await killedBackup();
			altering.backups = never;
			failing.backups = never;
			await runAgain(id);
			const view = await listed(id);
			assert.deepEqual([text(stores.backups.get(copyOf(id))), view.completeness, view.objectsUnchecked], expected);
		});
});

/** The first time the bytes of the file are asked of the store they are wrong ones, while its ETag is that of the right. */
function misreadOnce(t, store, isFile) {
	const real = globalThis.fetch;
	let reads = 0;
	t.mock.method(globalThis, "fetch", async (input, init) => {
		const response = await real(input, init);
		const url = new URL(input instanceof Request ? input.url : input);
		const wrong = url.host.startsWith(store) && (init?.method ?? "GET") === "GET" && isFile(url.pathname) && !reads++;
		return wrong ? new Response(encode(WRONG), { status: response.status, headers: response.headers }) : response;
	});
	return () => reads;
}

test("an original that is read wrong once: the wrong bytes are not taken for the copy", async (t) => {
	for (const [name, etags] of [
		["both stores tell checksums", {}],
		["the mail store gives opaque ETags", { mail: opaque }],
		["the backup store gives opaque ETags", { backups: opaque }],
	])
		await t.test(name, async (t) => {
			const fixture = await bytesFixture(t, etags);
			const { stores, row, listed, backUp, copyOf } = fixture;
			const reads = misreadOnce(t, "mail", (path) => path.endsWith(FILE));
			const id = await backUp();
			assert.ok(reads() > 1);
			assert.equal(text(stores.backups.get(copyOf(id))), GOOD);
			assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
			assert.equal((await listed(id)).completeness, "complete");
		});
});

test("a copy that is read wrong once while it is put back: the wrong bytes are not left as the mail", async (t) => {
	const fixture = await bytesFixture(t);
	const { stores, backUp, restore } = fixture;
	const id = await backUp();
	stores.mail.clear();
	misreadOnce(t, "backups", isCopy);
	const result = await restore(id);
	assert.deepEqual([result.restored, result.failed], [FILES - 1, 1]);
	assert.equal(stores.mail.has(FILE), false);
	assert.equal((await restore(id)).failed, 0);
	assert.equal(text(stores.mail.get(FILE)), GOOD);
});

test("a restore looks at the bytes it puts back, also where the store tells no checksum of its own", async (t) => {
	for (const [name, backups] of [
		["an ETag that tells nothing", inParts],
		["an opaque ETag", opaque],
		["its own checksum", md5],
	])
		await t.test(name, async (t) => {
			const fixture = await bytesFixture(t, { backups });
			const { stores, headers, requests, backUp, restore, copyOf } = fixture;
			const id = await backUp();
			// Damaged where it lies: the store keeps what it was told of the object.
			headers.backups = (metadata) =>
				"x-amz-meta-kite-md5" in metadata ? metadata : { "x-amz-meta-kite-md5": md5(encode(GOOD)) };
			stores.backups.set(copyOf(id), encode(WRONG));
			stores.mail.clear();
			requests.length = 0;
			const result = await restore(id);
			assert.deepEqual([result.restored, result.failed, result.unchecked], [FILES, 0, 1]);
			assert.equal(text(stores.mail.get(FILE)), WRONG);
			if (backups !== inParts) return;
			const reads = requests.filter((request) => /^backups GET .*\/files\//.test(request));
			assert.equal(reads.length, FILES, "each copy is read once, to put it back");
		});
});

test("the server's own disk: a file that changed on it is put back and counted as not checked", async (t) => {
	const fixture = await bytesFixture(t);
	const { db, files, originals, backUp, restore } = fixture;
	db.db.exec("DELETE FROM storage_routes; DELETE FROM storage_stores;");
	lib.clearStorageConfigCache();
	for (const [key, bytes] of originals) await files.put(key, bytes);
	const id = await backUp();
	const path = readdirSync(files.root, { recursive: true }).find((name) => isCopy(`/${name}`));
	assert.equal(readFileSync(join(files.root, path), "utf8"), GOOD);
	writeFileSync(join(files.root, path), WRONG);
	for (const key of originals.keys()) await files.delete(key);
	const result = await restore(id);
	assert.deepEqual([result.restored, result.failed, result.unchecked], [FILES, 0, 1]);
	assert.equal(await (await files.get(FILE)).text(), WRONG);
});

test("a copy of another size than the list gives is refused with a reason of its own, unless its checksum proves it", async (t) => {
	for (const [name, bytes, expected] of [
		["cut off", "raw", { counts: [FILES - 1, 1, 1], why: ["size"], mail: undefined }],
		["proven", "raw mail 7, longer", { counts: [FILES, 0, undefined], why: [], mail: "raw mail 7, longer" }],
	])
		await t.test(name, async (t) => {
			const fixture = await bytesFixture(t);
			const { env, stores, headers, backUp, restore, copyOf, request } = fixture;
			const id = await backUp();
			headers.backups = (metadata) =>
				"x-amz-meta-kite-md5" in metadata
					? metadata
					: { "x-amz-meta-kite-md5": md5(encode(name === "proven" ? bytes : GOOD)) };
			stores.backups.set(copyOf(id), encode(bytes));
			stores.mail.clear();
			const result = await restore(id);
			assert.deepEqual([result.restored, result.failed, result.wrongSize], expected.counts);
			assert.equal(result.unchecked, undefined);
			const back = stores.mail.get(FILE);
			assert.equal(back && text(back), expected.mail);
			globalThis.__kiteNodeEnv = env;
			const { body } = await request(lib.objectsRoute.GET, "GET", id);
			assert.deepEqual(
				body.restore.map((file) => [file.name, file.why]),
				expected.why.map((why) => ['Email "Subject 7"', why]),
			);
		});
});

test("a copy that hangs when it is read back is waited for once", async (t) => {
	const real = globalThis.setTimeout;
	t.mock.method(globalThis, "setTimeout", (run, ms, ...rest) => real(run, ms / 50, ...rest));
	const fixture = await bytesFixture(t, { backups: opaque });
	const { failing, requests, stores, row, listed, backUp, work, copyOf } = fixture;
	failing.backups = (key, method) =>
		method === "GET" && isCopy(key) && Date.now() < START + MINUTE && new Promise(() => {});
	const id = await backUp(START + MINUTE);
	assert.equal(requests.filter((request) => request.startsWith("backups GET") && isCopy(request)).length, 1);
	assert.deepEqual(totals(row(id)), ["copying", FILES - 1, 1, 0], "not counted before it was compared");
	assert.ok(stores.backups.has(copyOf(id)), "and not thrown away");
	await work();
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal((await listed(id)).completeness, "complete");
});

test("a backup from before copies carried a checksum is put back whole", async (t) => {
	for (const [name, backups, unchecked] of [
		["its store tells checksums", md5],
		["its store tells none", inParts],
		["its store gives opaque ETags", opaque, FILES],
	])
		await t.test(name, async (t) => {
			const fixture = await bytesFixture(t, { backups });
			const { db, stores, originals, headers, row, backUp, restore } = fixture;
			const id = await backUp();
			headers.backups = () => ({});
			const { run, step, part, count, size, missing, failed } = JSON.parse(row(id).objects_cursor);
			const old = { run, step, source: "bodies", after: null, part, count, size, missing, failed };
			db.db.prepare("UPDATE backups SET objects_cursor = ? WHERE id = ?").run(JSON.stringify(old), id);
			stores.mail.clear();
			const result = await restore(id);
			assert.deepEqual([result.restored, result.failed, result.unchecked], [FILES, 0, unchecked]);
			for (const [key, bytes] of originals) assert.equal(text(stores.mail.get(key)), text(bytes), key);
		});
});
