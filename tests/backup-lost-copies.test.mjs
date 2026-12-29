import assert from "node:assert/strict";
import test from "node:test";
import { FILES, lib, md5, MINUTE, outageFixture, rawKey, START } from "./support/backup-outage.mjs";

/** Copies are judged by their content: a good one is never thrown away, and one that no list names is found again. */

const FILE = rawKey(7);
const always = () => true;
const never = () => false;
const encode = (value) => new TextEncoder().encode(value);
const text = (bytes) => new TextDecoder().decode(bytes);
const totals = (row) => [row.objects_status, row.objects_count, row.objects_failed, row.objects_missing];
/** Like SSE-KMS: 32 hex characters that are no hash of the content, and a header that says so. */
const encrypted = (bytes) => md5(`another key ${text(bytes)}`);
const withKms = (metadata) => ({ ...metadata, "x-amz-server-side-encryption": "aws:kms" });

async function lostFixture(t, { etags = md5 } = {}) {
	const fixture = await outageFixture(t);
	const { env, db, stores, row, work } = fixture;
	fixture.etags.mail = etags;
	fixture.etags.backups = etags;
	const retry = async (id) => {
		lib.clearStorageConfigCache();
		const started = await lib.retryBackupObjectsCopy(env, id);
		await work();
		return started;
	};
	const restore = async (id) => {
		lib.clearStorageConfigCache();
		assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
		await work();
		return JSON.parse(row(id).objects_restore);
	};
	const partKeys = (id) => [...stores.backups.keys()].filter((key) => key.includes(`-${id}/manifest/`)).sort();
	const partOf = (id, key) => partKeys(id).find((part) => text(stores.backups.get(part)).includes(key));
	const damage = (id, key) => stores.backups.set(partOf(id, key), encode('{"objects":[{"ke'));
	const listOf = (id) => partKeys(id).map((part) => JSON.parse(text(stores.backups.get(part))));
	const copyOf = (id, key) => `${row(id).objects_prefix}files/${key}`;
	/** The mail is deleted for good, with its file. */
	const deleteMail = (...keys) => {
		for (const key of keys) {
			db.db.prepare("DELETE FROM messages WHERE raw_r2_key = ?").run(key);
			stores.mail.delete(key);
		}
	};
	const cursor = (id) => JSON.parse(row(id).objects_cursor);
	const setCursor = (id, value) =>
		db.db.prepare("UPDATE backups SET objects_cursor = ? WHERE id = ?").run(JSON.stringify(value), id);
	return { ...fixture, retry, restore, damage, listOf, partOf, copyOf, deleteMail, cursor, setCursor };
}

/** A backup of which one file failed, so that Retry has work, and whose list lost the part that names `FILE`. */
async function damagedBackup(fixture) {
	const { failing, backUp, damage } = fixture;
	failing.mail = (key) => key === rawKey(44);
	const id = await backUp();
	failing.mail = never;
	damage(id, FILE);
	return id;
}

/** The timers that wait for a store run fifty times faster. */
function hurry(t) {
	const real = globalThis.setTimeout;
	t.mock.method(globalThis, "setTimeout", (run, ms, ...rest) => real(run, ms / 50, ...rest));
}

const READ_FAILURES = {
	"a 500": () => true,
	"a 503": () => ({ status: 503, code: "SlowDown" }),
	"a 403": () => ({ status: 403, code: "AccessDenied" }),
	"a lost connection": () => "network",
	"a read that hangs": () => new Promise(() => {}),
};

for (const [name, failure] of Object.entries(READ_FAILURES)) {
	for (const side of ["mail", "backups"]) {
		test(`${name} of ${side} while a copy is read back: the copy stays and counts at the next look`, async (t) => {
			if (name.includes("hangs")) hurry(t);
			const fixture = await lostFixture(t, { etags: encrypted });
			const { stores, failing, requests, row, listed, backUp, work, copyOf, cursor } = fixture;
			let reads = 0;
			const during = (key, method) => method === "GET" && key.endsWith(FILE) && Date.now() < START + MINUTE;
			failing[side] = (key, method) => {
				if (!during(key, method)) return false;
				// The first read of the original is the copy itself.
				return side === "mail" && reads++ === 0 ? false : failure();
			};
			// A target read-back reads the copy from the backup store too, whichever side fails.
			if (side === "mail") failing.backups = (key, method) => during(key, method) && failure();
			fixture.etags.mail = md5;
			const id = await backUp(START + MINUTE);
			assert.deepEqual(totals(row(id)), ["copying", FILES - 1, 1, 0], "not counted before it was compared");
			assert.deepEqual(cursor(id).refused, [FILE]);
			assert.ok(stores.backups.has(copyOf(id, FILE)), "and not thrown away");
			requests.length = 0;
			await work();
			assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
			assert.equal((await listed(id)).completeness, "complete");
			assert.equal(cursor(id).refused, undefined);
			assert.deepEqual(
				requests.filter((request) => /(PUT|DELETE) .*\/files\//.test(request)),
				[],
				"it was good, so it is not copied again",
			);
		});
	}
}

test("a refused copy of the right size is looked at, not taken: it is copied again", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, originals, altering, failing, etags, row, backUp, work, copyOf, cursor } = fixture;
	etags.backups = (bytes) => `${md5(bytes)}-1`;
	altering.backups = (key) => key.endsWith(FILE) && Date.now() < START + MINUTE;
	failing.backups = (_key, method) => method === "DELETE";
	const id = await backUp(START + MINUTE);
	assert.deepEqual(cursor(id).refused, [FILE]);
	assert.notEqual(text(stores.backups.get(copyOf(id, FILE))), text(originals.get(FILE)));
	await work();
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal(text(stores.backups.get(copyOf(id, FILE))), text(originals.get(FILE)));
});

test("a refused name that an older release left behind does not keep a good copy from a restore", async (t) => {
	for (const checksum of [true, false]) {
		await t.test(checksum ? "with a checksum" : "without one it is counted apart", async (t) => {
			const fixture = await lostFixture(t);
			const { stores, headers, backUp, restore, cursor, setCursor } = fixture;
			if (!checksum) headers.backups = () => ({});
			const id = await backUp();
			// The older release copied the file, listed it, and raised the step without the mark.
			setCursor(id, { ...cursor(id), refused: [FILE], step: cursor(id).step + 1 });
			stores.mail.clear();
			const result = await restore(id);
			assert.deepEqual([result.restored, result.failed, result.unchecked], [FILES, 0, checksum ? undefined : 1]);
		});
	}
});

test("a list that was left half made: what only an older line calls copied is counted apart", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, headers, backUp, restore, cursor, setCursor } = fixture;
	headers.backups = () => ({});
	const id = await backUp();
	const before = { count: FILES, size: 1, missing: 0, failed: 0, unreachable: 0, sample: [] };
	setCursor(id, { ...cursor(id), rebuild: { parts: 3, part: 1, exact: true, tries: 0, before } });
	stores.mail.clear();
	const result = await restore(id);
	assert.deepEqual([result.restored, result.failed, result.unchecked], [FILES, 0, FILES]);
});

test("copies of deleted mail that only the damaged part named are found, checked and used again", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, originals, row, listed, retry, restore, deleteMail, listOf } = fixture;
	const id = await damagedBackup(fixture);
	const other = rawKey(30);
	deleteMail(FILE, rawKey(8), other);
	assert.equal(await retry(id), true);
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	const view = await listed(id);
	assert.deepEqual([view.completeness, view.objectsRecovered, view.objectsKept], ["complete", 2, 0]);
	const named = listOf(id).flatMap((part) => part.objects.map((object) => object.key));
	assert.equal(named.length, FILES, "each once, also the one a readable part still named");
	assert.equal(new Set(named).size, FILES);
	stores.mail.clear();
	const result = await restore(id);
	assert.deepEqual([result.restored, result.failed, result.unchecked], [FILES, 0, undefined]);
	for (const [key, bytes] of originals) assert.equal(text(stores.mail.get(key)), text(bytes));
	assert.equal((await listed(id)).objectsRecovered, 2, "still said after a restore");
	assert.equal(await retry(id), false);
});

const NO_PROOF = {
	"the copy holds other bytes": ({ stores, copyOf }, id) => stores.backups.set(copyOf(id, FILE), encode("other text")),
	"the store dropped the checksum": ({ headers }) => (headers.backups = () => ({})),
	"the copy cannot be read": ({ failing }) =>
		(failing.backups = (key, method) => method === "GET" && key.endsWith(FILE)),
};
for (const [name, prepare] of Object.entries(NO_PROOF)) {
	test(`a copy that no list names and ${name}: kept, reported, not used`, async (t) => {
		const fixture = await lostFixture(t);
		const { stores, requests, row, listed, retry, restore, deleteMail, copyOf } = fixture;
		const id = await damagedBackup(fixture);
		deleteMail(FILE);
		prepare(fixture, id);
		for (let again = 0; again < 2; again++) {
			assert.equal(await retry(id), true);
			assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
			const view = await listed(id);
			assert.deepEqual([view.completeness, view.objectsKept], ["incomplete", 1]);
		}
		assert.ok(stores.backups.has(copyOf(id, FILE)));
		assert.ok(!requests.some((request) => /DELETE .*\/files\//.test(request)));
		stores.mail.clear();
		const result = await restore(id);
		assert.deepEqual([result.restored, result.failed], [FILES - 1, 1]);
		assert.deepEqual(result.sample, [{ key: FILE, why: "unverified" }]);
		assert.equal(stores.mail.has(FILE), false);
	});
}

test("a copy that could not be checked is used once its original can be compared", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, headers, originals, row, listed, retry, deleteMail } = fixture;
	headers.backups = () => ({});
	const id = await damagedBackup(fixture);
	deleteMail(FILE);
	await retry(id);
	assert.equal((await listed(id)).objectsKept, 1);
	stores.mail.set(FILE, originals.get(FILE));
	await retry(id);
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.deepEqual([(await listed(id)).objectsKept, (await listed(id)).completeness], [0, "complete"]);
});

test("a folder that cannot be listed ends the search and costs the backup nothing else", async (t) => {
	const fixture = await lostFixture(t);
	const { failing, queue, row, listed, retry, deleteMail } = fixture;
	const id = await damagedBackup(fixture);
	deleteMail(FILE);
	failing.backups = (key) => !key && { status: 403, code: "AccessDenied" };
	const started = Date.now();
	await retry(id);
	assert.equal(queue.length, 0);
	assert.ok(Date.now() - started <= 60 * MINUTE);
	assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
	assert.equal((await listed(id)).objectsSearchUnfinished, true);
	failing.backups = never;
	await retry(id);
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal((await listed(id)).objectsSearchUnfinished, false);
});

test("a list that cannot be read during the search is never taken for one that names nothing", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, failing, row, listed, retry, deleteMail, partOf } = fixture;
	const id = await damagedBackup(fixture);
	deleteMail(FILE, rawKey(30));
	const readable = partOf(id, rawKey(30));
	let searching = false;
	failing.backups = (key, method) => {
		searching ||= !key;
		return searching && method === "GET" && key === readable;
	};
	await retry(id);
	assert.ok(searching);
	assert.equal(row(id).objects_status, "completed");
	assert.equal((await listed(id)).objectsSearchUnfinished, true);
	assert.equal((await listed(id)).objectsRecovered, 0);
	assert.ok(text(stores.backups.get(readable)).includes(rawKey(30)));
});

test("an original that changed since does not replace the copy of what it was", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, originals, row, listed, retry, copyOf } = fixture;
	const id = await damagedBackup(fixture);
	for (const changed of ["raw mail 8", "something longer"]) {
		stores.mail.set(FILE, encode(changed));
		await retry(id);
		assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
		assert.equal((await listed(id)).objectsChanged, 1);
		assert.equal(text(stores.backups.get(copyOf(id, FILE))), text(originals.get(FILE)));
		fixture.damage(id, FILE);
		fixture.db.db.prepare("UPDATE backups SET objects_failed = 1, objects_count = objects_count - 1").run();
	}
});

test("a file whose own metadata leaves no room is copied without a checksum", async (t) => {
	const fixture = await lostFixture(t);
	const { env, stores, backUp, copyOf, listed } = fixture;
	const filename = "\u6587".repeat(180);
	stores.mail.delete(FILE);
	await env.BUCKET.put(FILE, "raw mail 7", { customMetadata: { filename } });
	const id = await backUp();
	assert.deepEqual((await env.BUCKET.head(copyOf(id, FILE))).customMetadata, { filename });
	assert.equal((await listed(id)).completeness, "complete");
});

/** The list is made again while Mail is away, and no copy has a checksum. */
async function uncheckedBackup(fixture) {
	const { headers, down, retry } = fixture;
	headers.backups = () => ({});
	const id = await damagedBackup(fixture);
	down.mail = always;
	await retry(id);
	return id;
}

test("copies that cannot be compared stay counted, but the backup is not called complete until they are", async (t) => {
	const fixture = await lostFixture(t);
	const { down, failing, row, listed, retry } = fixture;
	const id = await uncheckedBackup(fixture);
	assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
	assert.equal((await listed(id)).objectsUnchecked, FILES - 1);
	// The file that was never copied is there again, the others can still not be read.
	down.mail = never;
	failing.mail = (key) => key !== rawKey(44);
	await retry(id);
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.deepEqual([(await listed(id)).completeness, (await listed(id)).objectsUnchecked], ["unknown", FILES - 1]);
	failing.mail = never;
	assert.equal(await retry(id), true, "Retry is there for them alone");
	assert.deepEqual([(await listed(id)).completeness, (await listed(id)).objectsUnchecked], ["complete", 0]);
	assert.equal(await retry(id), false);
});

test("Mail is lost for good: unchecked copies come back, the result says so, and Retry ends without asking it", async (t) => {
	const fixture = await lostFixture(t);
	const { db, stores, files, down, requests, queue, listed, retry, restore } = fixture;
	const id = await uncheckedBackup(fixture);
	for (let again = 0; again < 2; again++) {
		requests.length = 0;
		const started = Date.now();
		assert.equal(await retry(id), true);
		assert.equal(queue.length, 0);
		assert.ok(Date.now() - started <= 21 * MINUTE);
		assert.deepEqual(
			requests.filter((request) => request.startsWith("mail")),
			[],
		);
	}
	stores.mail.clear();
	db.db.exec("UPDATE storage_routes SET store_id = 'default' WHERE object_class = 'mail'");
	down.mail = always;
	const result = await restore(id);
	assert.deepEqual([result.restored, result.unchecked, result.absent], [FILES - 1, FILES - 1, 1]);
	assert.equal(await (await files.get(FILE)).text(), "raw mail 7");
	assert.equal((await listed(id)).objectsUnchecked, FILES - 1, "still not taken for checked");
});

test("an older release that writes the list drops what it does not know; the backup is then what it is on main", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, down, row, listed, restore, listOf, partOf, cursor, setCursor } = fixture;
	const id = await uncheckedBackup(fixture);
	const [key] = listOf(id).flatMap((part) => part.unchecked ?? []);
	const part = partOf(id, key);
	const { unchecked: _unchecked, ...known } = JSON.parse(text(stores.backups.get(part)));
	stores.backups.set(part, encode(JSON.stringify(known)));
	const { exactAt, ...run } = cursor(id);
	setCursor(id, { ...run, exactAt, step: run.step + 1 });
	assert.notEqual((await listed(id)).completeness, "complete");
	down.mail = never;
	stores.mail.clear();
	const result = await restore(id);
	assert.equal(result.restored, FILES - 1);
	assert.equal(result.failed, row(id).objects_failed - 1);
});

test("a restore that meets a damaged list makes Retry possible, and then everything comes back", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, originals, row, listed, backUp, retry, restore, damage } = fixture;
	const id = await backUp();
	assert.equal((await listed(id)).completeness, "complete");
	damage(id, FILE);
	for (const key of [...stores.mail.keys()]) if (key.startsWith("inbound/")) stores.mail.delete(key);
	for (let again = 0; again < 2; again++) {
		await restore(id);
		assert.deepEqual(totals(row(id)), ["completed", FILES - 20, 20, 0], "counted once");
	}
	assert.equal((await listed(id)).completeness, "incomplete");
	stores.mail.clear();
	assert.equal(await retry(id), true);
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	const result = await restore(id);
	assert.deepEqual([result.restored, result.failed], [FILES, 0]);
	for (const [key, bytes] of originals) assert.equal(text(stores.mail.get(key)), text(bytes));
});

test("a refused copy stays refused while the list is made again", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, altering, failing, down, row, listed, backUp, retry, restore, damage, cursor } = fixture;
	altering.backups = (key) => key.endsWith(FILE);
	failing.backups = (_key, method) => method === "DELETE";
	fixture.headers.backups = () => ({});
	const id = await backUp();
	assert.deepEqual(cursor(id).refused, [FILE]);
	damage(id, rawKey(30));
	await restore(id);
	down.mail = always;
	await retry(id);
	assert.deepEqual(cursor(id).refused, [FILE]);
	assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
	assert.equal((await listed(id)).completeness, "incomplete");
	down.mail = never;
	stores.mail.clear();
	const result = await restore(id);
	assert.deepEqual([result.restored, stores.mail.has(FILE)], [FILES - 1, false]);
});

test("a refused copy that still cannot be read is not written over", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, etags, failing, requests, row, backUp, work, copyOf } = fixture;
	etags.backups = encrypted;
	failing.backups = (key, method) => method === "GET" && key.endsWith(FILE);
	const id = await backUp(START + MINUTE);
	stores.mail.set(FILE, encode("raw mail 8"));
	requests.length = 0;
	await work();
	assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
	assert.ok(!requests.some((request) => /(PUT|DELETE) .*\/files\//.test(request)));
	assert.equal(text(stores.backups.get(copyOf(id, FILE))), "raw mail 7");
});

test("a refused copy whose original is gone is said to be found, not gone, and counts once it can be read", async (t) => {
	const fixture = await lostFixture(t);
	const { etags, headers, failing, row, listed, backUp, work, retry, restore, deleteMail } = fixture;
	etags.backups = encrypted;
	headers.backups = () => ({});
	failing.backups = (key, method) => method === "GET" && key.endsWith(FILE);
	const id = await backUp(START + MINUTE);
	const original = fixture.stores.mail.get(FILE);
	deleteMail(FILE);
	failing.backups = never;
	await work();
	assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
	const view = await listed(id);
	assert.deepEqual([view.completeness, view.objectsKept], ["incomplete", 1]);
	fixture.stores.mail.clear();
	assert.deepEqual((await restore(id)).sample, [{ key: FILE, why: "unverified" }]);
	fixture.stores.mail.set(FILE, original);
	await retry(id);
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
});

test("a refused copy that cannot be read is not written over either when its original has another size now", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, failing, requests, row, backUp, work, copyOf } = fixture;
	fixture.etags.backups = encrypted;
	fixture.headers.backups = () => ({});
	failing.backups = (key, method) => method === "GET" && key.endsWith(FILE);
	const id = await backUp(START + MINUTE);
	stores.mail.set(FILE, encode("raw mail 7, and more of it"));
	requests.length = 0;
	await work();
	assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
	assert.ok(!requests.some((request) => /(PUT|DELETE) .*\/files\//.test(request)));
	assert.equal(text(stores.backups.get(copyOf(id, FILE))), "raw mail 7");
});

test("a batch of nothing but found copies is written down, so that a later Retry looks at them again", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, originals, failing, row, listed, backUp, retry, damage } = fixture;
	fixture.etags.backups = encrypted;
	fixture.headers.backups = () => ({});
	const BODY = "bodies/msg-00.html";
	failing.backups = (key, method) => method === "GET" && key.endsWith(BODY);
	const id = await backUp();
	stores.mail.delete(BODY);
	damage(id, FILE);
	await retry(id);
	assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
	assert.equal((await listed(id)).objectsKept, 1);
	assert.ok(fixture.partOf(id, BODY), "a part names it");
	failing.backups = never;
	stores.mail.set(BODY, originals.get(BODY));
	await retry(id);
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
});

test("a found name in the list that is no mail file is not asked for, and counts as failed", async (t) => {
	const { env, stores, row, backUp, restore, partOf } = await lostFixture(t);
	const id = await backUp();
	await env.BUCKET.put("drive/item", "a file of Drive");
	const part = partOf(id, FILE);
	stores.backups.set(
		part,
		encode(JSON.stringify({ ...JSON.parse(text(stores.backups.get(part))), kept: ["drive/item"] })),
	);
	const result = await restore(id);
	assert.deepEqual([result.present, result.failed], [FILES, 1]);
	assert.equal(row(id).objects_count, FILES);
});

test("a damaged part of files that had failed already does not count them twice", async (t) => {
	const { failing, row, listed, backUp, retry, restore, damage } = await lostFixture(t);
	failing.mail = (_key, method) => method === "GET";
	const id = await backUp();
	assert.deepEqual(totals(row(id)), ["completed", 0, FILES, 0]);
	failing.mail = never;
	damage(id, FILE);
	await restore(id);
	assert.deepEqual(totals(row(id)), ["completed", 0, FILES, 0]);
	await retry(id);
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal((await listed(id)).completeness, "complete");
});

test("a damaged part of files that were gone: the backup is not complete while its list cannot be read", async (t) => {
	const { stores, row, listed, backUp, restore, damage } = await lostFixture(t);
	stores.mail.clear();
	const id = await backUp();
	assert.deepEqual(totals(row(id)), ["completed", 0, 0, FILES]);
	damage(id, FILE);
	await restore(id);
	assert.deepEqual(totals(row(id)), ["completed", 0, 20, FILES - 20]);
	assert.equal((await listed(id)).completeness, "incomplete");
});

test("files not found by an older release stay not known beside copies that were not compared", async (t) => {
	const { stores, row, listed, backUp, cursor, setCursor } = await lostFixture(t);
	stores.mail.delete(FILE);
	const id = await backUp();
	assert.equal((await listed(id)).objectsMissingUnknown, false);
	const { exactAt: _exactAt, ...run } = cursor(id);
	setCursor(id, { ...run, unchecked: 1 });
	assert.equal(row(id).objects_missing, 1);
	assert.equal((await listed(id)).objectsMissingUnknown, true);
});

/** What a list can answer that is not one. */
const NO_LIST = {
	"answers 403": ({ failing }) => (failing.backups = (key) => !key && { status: 403, code: "AccessDenied" }),
	"answers something else": ({ failing }) => (failing.backups = (key) => !key && { status: 200, code: "Busy" }),
};
for (const [name, refuse] of Object.entries(NO_LIST))
	test(`a folder that ${name} while new mail fills the count: not known, and Retry goes on`, async (t) => {
		const fixture = await lostFixture(t);
		const { db, stores, failing, row, listed, retry, deleteMail } = fixture;
		const id = await damagedBackup(fixture);
		deleteMail(FILE);
		const added = rawKey(90);
		stores.mail.set(added, encode("new"));
		db.db.exec(
			`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, raw_r2_key, created_at) VALUES ('new', 'owner', 'mailbox-a', 'inbound', 'a@outside.test', 'alex@example.com', 'New', 'Hello', 'received', '${added}', 1)`,
		);
		refuse(fixture);
		await retry(id);
		assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
		const view = await listed(id);
		assert.deepEqual([view.completeness, view.objectsSearchUnfinished], ["unknown", true]);
		failing.backups = never;
		assert.equal(await retry(id), true);
		const after = await listed(id);
		assert.deepEqual(
			[after.completeness, after.objectsRecovered, after.objectsCount, after.objectsSearchUnfinished],
			["complete", 1, FILES + 1, false],
		);
	});

test("a search whose message is lost ends after a while and says so", async (t) => {
	const fixture = await lostFixture(t);
	const { env, queue, failing, setTime, listed, retry, deleteMail, cursor } = fixture;
	const id = await damagedBackup(fixture);
	deleteMail(FILE);
	await lib.retryBackupObjectsCopy(env, id);
	while (!cursor(id).search) await lib.processBackupObjectsMessage(env, queue.shift().body);
	queue.length = 0;
	setTime(Date.now() + 40 * MINUTE);
	await lib.failStaleBackups(env, new Date());
	const view = await listed(id);
	assert.deepEqual([view.objectsStatus, view.objectsSearchUnfinished], ["completed", true]);
	failing.mail = never;
	await retry(id);
	assert.equal((await listed(id)).completeness, "complete");
});

test("a normal backup costs no list, no extra read and no question more", async (t) => {
	const { requests, backUp } = await lostFixture(t);
	await backUp();
	const kinds = Object.groupBy(requests, (request) => request.split("/")[0]);
	const count = (start) => requests.filter((request) => request.startsWith(start)).length;
	assert.equal(count("backups LIST"), 0, Object.keys(kinds).join());
	assert.equal(count("mail HEAD"), FILES);
	assert.equal(count("mail GET"), FILES);
	assert.equal(requests.filter((request) => /backups HEAD .*\/files\//.test(request)).length, FILES);
	assert.equal(requests.filter((request) => /backups GET .*\/objects\//.test(request)).length, 0);
});

test("only a real checksum is written on a copy, and a restored file does not carry it", async (t) => {
	const cases = {
		md5: { etag: md5, says: true },
		"an upload in parts": { etag: (bytes) => `${md5(bytes)}-2`, says: false },
		"a KMS key": { etag: encrypted, headers: withKms, says: false },
		"a key of the client": {
			etag: encrypted,
			headers: (metadata) => ({ ...metadata, "x-amz-server-side-encryption-customer-algorithm": "AES256" }),
			says: false,
		},
	};
	for (const [name, { etag, headers, says }] of Object.entries(cases)) {
		await t.test(name, async (t) => {
			const fixture = await lostFixture(t);
			const { stores, etags, env, backUp, restore, copyOf } = fixture;
			etags.mail = etag;
			if (headers) fixture.headers.mail = headers;
			const id = await backUp();
			const head = await env.BUCKET.head(copyOf(id, FILE));
			assert.equal(head.customMetadata["kite-md5"], says ? md5(encode("raw mail 7")) : undefined);
			stores.mail.clear();
			fixture.headers.mail = (metadata) => metadata;
			await restore(id);
			assert.deepEqual((await env.BUCKET.head(FILE)).customMetadata, {});
		});
	}
});

// A copy without a checksum that is not its original: which of the two is wrong is not known, so the copy stays.

/** Bytes of the same length that are not the mail. */
const WRONG = "raw mail X";
/** What the original's store does from the moment of Retry on. */
const BAD_ORIGINALS = {
	"the original went bad on disk": ({ stores }) => stores.mail.set(FILE, encode(WRONG)),
	"the original was replaced, as its store proves": ({ stores, etags }) => {
		etags.mail = md5;
		stores.mail.set(FILE, encode(WRONG));
	},
	"the original is shorter now": ({ stores }) => stores.mail.set(FILE, encode("raw")),
	"reads of the original come back changed for 20 minutes": ({ stores, originals, etags }) => {
		const until = Date.now() + 20 * MINUTE;
		const { get } = stores.mail;
		const told = etags.mail;
		stores.mail.get = (key) => (key === FILE && Date.now() < until ? encode(WRONG) : get.call(stores.mail, key));
		// The store does not notice: it still tells the checksum of what was once written.
		etags.mail = (bytes) => told(text(bytes) === WRONG ? originals.get(FILE) : bytes);
	},
};
/** Why a copy has no checksum. */
const WITHOUT_CHECKSUM = {
	"made before Kite noted one": ({ headers, etags }) => {
		headers.backups = () => ({});
		// No hash of the content, or the two stores would show without a read that nothing is wrong with the copy.
		etags.backups = (bytes) => `${md5(bytes)}-1`;
	},
	"of an original uploaded in parts": ({ etags }) => (etags.mail = (bytes) => `${md5(bytes)}-2`),
};
for (const [made, prepare] of Object.entries(WITHOUT_CHECKSUM))
	for (const [name, spoil] of Object.entries(BAD_ORIGINALS))
		test(`a copy ${made}, and ${name}: the copy stays, comes back, and the backup is not called complete`, async (t) => {
			const fixture = await lostFixture(t);
			const { stores, originals, row, listed, retry, restore, copyOf } = fixture;
			prepare(fixture);
			const id = await damagedBackup(fixture);
			const { get } = stores.mail;
			spoil(fixture);
			for (let again = 0; again < 2; again++) {
				await retry(id);
				assert.equal(text(stores.backups.get(copyOf(id, FILE))), text(originals.get(FILE)), "not written over");
				assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
				// Reads that are right again settle it; anything else stays not known.
				if (!name.startsWith("reads"))
					assert.deepEqual([(await listed(id)).completeness, (await listed(id)).objectsUnchecked], ["unknown", 1]);
			}
			stores.mail.get = get;
			stores.mail.clear();
			const result = await restore(id);
			assert.deepEqual([result.restored, result.failed], [FILES, 0]);
			for (const [key, bytes] of originals) assert.equal(text(stores.mail.get(key)), text(bytes), key);
		});

/** Makes the copy shorter than it was written. */
const tear = ({ stores, copyOf }, id) => stores.backups.set(copyOf(id, FILE), encode("raw"));

test("a copy that is shorter than its list says is torn: it is copied again", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, headers, failing, originals, row, listed, backUp, retry, damage, copyOf } = fixture;
	headers.backups = () => ({});
	failing.mail = (key) => key === rawKey(44);
	const id = await backUp();
	failing.mail = never;
	// The list is made again because of another part; the one that names the size of this file can be read.
	damage(id, rawKey(30));
	tear(fixture, id);
	await retry(id);
	assert.equal(text(stores.backups.get(copyOf(id, FILE))), text(originals.get(FILE)));
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal((await listed(id)).completeness, "complete");
});

test("a shorter copy whose size is written down nowhere stays, and is not called right", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, headers, row, listed, retry, copyOf } = fixture;
	headers.backups = () => ({});
	const id = await damagedBackup(fixture);
	tear(fixture, id);
	await retry(id);
	assert.equal(text(stores.backups.get(copyOf(id, FILE))), "raw");
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.deepEqual([(await listed(id)).completeness, (await listed(id)).objectsUnchecked], ["unknown", 1]);
});

for (const [name, original, expected] of [
	["the original matches it: the copy is the bad one and is made again", null, "raw mail 7"],
	["the original does not match it either: nothing is written over", "raw mail 9", WRONG],
])
	test(`a copy that contradicts its own checksum, and ${name}`, async (t) => {
		const fixture = await lostFixture(t);
		const { stores, headers, listed, retry, copyOf } = fixture;
		const checksum = { "x-amz-meta-kite-md5": md5(encode("raw mail 7")) };
		const id = await damagedBackup(fixture);
		headers.backups = (metadata) => ({ ...metadata, ...checksum });
		stores.backups.set(copyOf(id, FILE), encode(WRONG));
		if (original) stores.mail.set(FILE, encode(original));
		await retry(id);
		assert.equal(text(stores.backups.get(copyOf(id, FILE))), expected);
		assert.equal((await listed(id)).objectsUnchecked, original ? 1 : 0);
	});

test("a refused copy without a checksum that is not its original is not written over and does not count", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, etags, failing, row, listed, backUp, work, copyOf } = fixture;
	etags.mail = encrypted;
	fixture.headers.mail = withKms;
	etags.backups = md5;
	failing.backups = (key, method) => method === "GET" && key.endsWith(FILE);
	const id = await backUp(START + MINUTE);
	failing.backups = never;
	assert.deepEqual(fixture.cursor(id).refused, [FILE]);
	stores.mail.set(FILE, encode(WRONG));
	await work();
	assert.equal(text(stores.backups.get(copyOf(id, FILE))), "raw mail 7");
	assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
	assert.equal((await listed(id)).completeness, "incomplete");
});

/** Two stores in which nothing but the bytes tells about a copy; the first upload of `FILE` goes wrong. */
async function refusedOnce(t, { store, cut, deletes = false }) {
	const fixture = await lostFixture(t);
	const { stores, etags, headers, failing, altering, backUp, copyOf } = fixture;
	if (store === "encrypts the original") {
		etags.mail = encrypted;
		headers.mail = withKms;
	} else headers.backups = () => ({});
	altering.backups = (key) => key.endsWith(FILE);
	failing.backups = (key, method) => {
		if (!key.endsWith(FILE)) return false;
		// The store kept only the first bytes of what it was sent.
		if (cut && method !== "PUT") {
			const kept = [...stores.backups.keys()].find((name) => name.endsWith(FILE));
			if (kept) stores.backups.set(kept, stores.backups.get(kept).slice(0, 3));
		}
		return !deletes && method === "DELETE";
	};
	if (cut) {
		const tag = etags.backups;
		etags.backups = (bytes) => (text(bytes).startsWith("XXX") ? "cut" : tag(bytes));
	}
	const id = await backUp(START + MINUTE);
	const left = stores.backups.get(copyOf(id, FILE));
	altering.backups = never;
	failing.backups = never;
	return { ...fixture, id, left };
}

for (const store of ["encrypts the original", "drops the checksum"])
	for (const cut of [false, true])
		test(`a store that ${store}: a copy refused for being ${cut ? "cut short" : "altered"} is made again from the same original`, async (t) => {
			const { id, left, work, retry, stores, row, listed, cursor, copyOf } = await refusedOnce(t, { store, cut });
			assert.equal(text(left), cut ? "XXX" : "X".repeat(10));
			await work();
			await retry(id);
			assert.equal(text(stores.backups.get(copyOf(id, FILE))), "raw mail 7");
			assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
			assert.equal((await listed(id)).completeness, "complete");
			assert.deepEqual([cursor(id).refused, cursor(id).refusedFrom], [undefined, undefined]);
		});

test("a copy that was cut short is refused, not taken for one that could not be read: it is removed", async (t) => {
	const { left } = await refusedOnce(t, { store: "encrypts the original", cut: true, deletes: true });
	assert.equal(left, undefined);
});

test("a refused copy is made again after a restore and after its list was damaged", async (t) => {
	const fixture = await refusedOnce(t, { store: "encrypts the original" });
	const { id, stores, down, work, retry, restore, damage, row, copyOf } = fixture;
	down.mail = always;
	await work();
	down.mail = never;
	const [bytes] = [stores.mail.get(FILE)];
	stores.mail.delete(FILE);
	await restore(id);
	stores.mail.set(FILE, bytes);
	damage(id, rawKey(30));
	await retry(id);
	assert.equal(text(stores.backups.get(copyOf(id, FILE))), "raw mail 7");
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
});

for (const [name, change] of [
	["the original was replaced since", ({ stores }) => stores.mail.set(FILE, encode(WRONG))],
	[
		"an older Kite noted the refusal, without the original",
		({ id, cursor, setCursor }) => {
			const { refusedFrom, ...run } = cursor(id);
			assert.deepEqual(Object.keys(refusedFrom), [FILE]);
			setCursor(id, run);
		},
	],
	["the original has no ETag", ({ etags }) => (etags.mail = () => "")],
	[
		"something else was written there since",
		({ stores, id, copyOf }) => stores.backups.set(copyOf(id, FILE), encode(WRONG)),
	],
])
	test(`a refused copy is not written over when ${name}`, async (t) => {
		const fixture = await refusedOnce(t, { store: "encrypts the original" });
		const { id, stores, work, row, listed, copyOf } = fixture;
		change(fixture);
		const before = text(stores.backups.get(copyOf(id, FILE)));
		await work();
		assert.equal(text(stores.backups.get(copyOf(id, FILE))), before);
		assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
		assert.equal((await listed(id)).completeness, "incomplete");
	});

test("a copy refused because it could not be read back is not written over when the original goes bad on disk", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, etags, headers, failing, backUp, work, copyOf, cursor } = fixture;
	const ofFirst = encrypted(encode("raw mail 7"));
	etags.mail = (bytes) => (text(bytes) === WRONG ? ofFirst : encrypted(bytes));
	headers.mail = withKms;
	failing.backups = (key, method) => method === "GET" && key.endsWith(FILE);
	const id = await backUp(START + MINUTE);
	failing.backups = never;
	assert.deepEqual([cursor(id).refused, cursor(id).refusedFrom], [[FILE], undefined]);
	stores.mail.set(FILE, encode(WRONG));
	await work();
	assert.equal(text(stores.backups.get(copyOf(id, FILE))), "raw mail 7");
});

for (const [name, empties, expected] of [
	["is followed by the rest", 2, ["complete", 1, false]],
	["never ends", Infinity, ["incomplete", 0, true]],
])
	test(`an empty page of the folder that says there is more, and ${name}: it is not the end`, async (t) => {
		const fixture = await lostFixture(t);
		const { listed, retry, deleteMail } = fixture;
		const id = await damagedBackup(fixture);
		deleteMail(FILE);
		const real = globalThis.fetch;
		let left = empties;
		t.mock.method(globalThis, "fetch", async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input);
			if (!url.searchParams.get("prefix")?.endsWith("/files/") || left-- <= 0) return real(input, init);
			return new Response(
				`<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>${left}</NextContinuationToken></ListBucketResult>`,
			);
		});
		await retry(id);
		const view = await listed(id);
		assert.deepEqual([view.completeness, view.objectsRecovered, view.objectsSearchUnfinished], expected);
	});

test("a copy that arrives altered during the first copying is refused and made again", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, originals, etags, altering, row, listed, backUp, work, copyOf } = fixture;
	// An upload in parts: the source has no content MD5 in its ETag, so only the checksum of the bytes sent tells.
	etags.mail = (bytes) => `${md5(bytes)}-2`;
	altering.backups = (key) => key.endsWith(FILE);
	const id = await backUp(START + MINUTE);
	assert.deepEqual(totals(row(id)), ["copying", FILES - 1, 1, 0]);
	assert.equal(stores.backups.has(copyOf(id, FILE)), false, "the altered copy was removed");
	altering.backups = never;
	await work();
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal((await listed(id)).completeness, "complete");
	assert.equal(text(stores.backups.get(copyOf(id, FILE))), text(originals.get(FILE)));
});

test("a restore puts back a copy whose bytes contradict the checksum it was written with, and says it was not checked", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, headers, backUp, restore, copyOf } = fixture;
	const id = await backUp();
	headers.backups = (metadata) =>
		"x-amz-meta-kite-md5" in metadata ? metadata : { ...metadata, "x-amz-meta-kite-md5": md5(encode("raw mail 7")) };
	stores.backups.set(copyOf(id, FILE), encode(WRONG));
	stores.mail.clear();
	const result = await restore(id);
	assert.deepEqual([result.restored, result.failed, result.unchecked], [FILES, 0, 1]);
	assert.equal(text(stores.mail.get(FILE)), WRONG);
});

test("a restore refuses a copy whose size differs from the one its list names", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, backUp, restore, copyOf } = fixture;
	const id = await backUp();
	stores.backups.set(copyOf(id, FILE), encode("raw"));
	stores.mail.clear();
	const result = await restore(id);
	assert.deepEqual([result.restored, result.failed], [FILES - 1, 1]);
	assert.equal(stores.mail.has(FILE), false);
});

test("a restore of a backup whose noted checksum does not match the bytes puts every file back without a check", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, headers, originals, backUp, restore } = fixture;
	const id = await backUp();
	headers.backups = (metadata) => ({ ...metadata, "x-amz-meta-kite-md5": md5(encode("a wrong note")) });
	stores.mail.clear();
	const result = await restore(id);
	assert.deepEqual([result.restored, result.failed, result.unchecked], [FILES, 0, FILES]);
	for (const [key, bytes] of originals) assert.equal(text(stores.mail.get(key)), text(bytes), key);
});

test("a Retry killed after rewriting an old part keeps the size it learned, so a torn copy is made again", async (t) => {
	const fixture = await lostFixture(t);
	const {
		env,
		db,
		stores,
		headers,
		failing,
		originals,
		row,
		listed,
		backUp,
		retry,
		damage,
		partOf,
		copyOf,
		cursor,
		setTime,
		work,
	} = fixture;
	headers.backups = () => ({});
	failing.mail = (key) => key === rawKey(44);
	const id = await backUp();
	failing.mail = never;
	const oldPart = partOf(id, FILE);
	stores.backups.set(copyOf(id, FILE), encode("raw"));
	damage(id, rawKey(30));
	const prepare = db.prepare.bind(db);
	let killed = false;
	const mock = t.mock.method(db, "prepare", (sql) => {
		if (
			!killed &&
			/UPDATE backups SET objects_cursor = \?, objects_status = \?/.test(sql) &&
			!text(stores.backups.get(oldPart)).includes(FILE)
		) {
			killed = true;
			throw new Error("killed");
		}
		return prepare(sql);
	});
	await assert.rejects(retry(id), /killed/);
	assert.ok(killed);
	mock.mock.restore();
	setTime(Date.now() + 11 * MINUTE);
	await lib.processBackupObjectsMessage(env, { kind: "backup.objects.copy", backupId: id, step: cursor(id).step });
	await work();
	assert.equal(text(stores.backups.get(copyOf(id, FILE))), text(originals.get(FILE)));
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal((await listed(id)).completeness, "complete");
});

test("a folder that says there is more without a token is not taken for its end", async (t) => {
	const fixture = await lostFixture(t);
	const { listed, retry, deleteMail } = fixture;
	const id = await damagedBackup(fixture);
	deleteMail(FILE);
	const real = globalThis.fetch;
	t.mock.method(globalThis, "fetch", async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (!url.searchParams.get("prefix")?.endsWith("/files/")) return real(input, init);
		return new Response("<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>");
	});
	await retry(id);
	assert.equal((await listed(id)).objectsSearchUnfinished, true);
});

test("a folder with many empty pages in a row goes on where Retry left it", async (t) => {
	const fixture = await lostFixture(t);
	const { listed, retry, deleteMail, cursor } = fixture;
	const id = await damagedBackup(fixture);
	deleteMail(FILE);
	const real = globalThis.fetch;
	t.mock.method(globalThis, "fetch", async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input);
		if (!url.searchParams.get("prefix")?.endsWith("/files/")) return real(input, init);
		const token = url.searchParams.get("continuation-token");
		const after = url.searchParams.get("start-after");
		if (!token && !after)
			return new Response(
				"<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t1</NextContinuationToken></ListBucketResult>",
			);
		const match = /^t(\d+)$/.exec(token ?? "");
		if (match && Number(match[1]) < 80)
			return new Response(
				`<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t${Number(match[1]) + 1}</NextContinuationToken></ListBucketResult>`,
			);
		return real(input, init);
	});
	await retry(id);
	assert.equal(cursor(id).search?.cursor, "t80");
	assert.equal((await listed(id)).objectsSearchUnfinished, true);
	await retry(id);
	const view = await listed(id);
	assert.deepEqual([view.completeness, view.objectsRecovered, view.objectsSearchUnfinished], ["complete", 1, false]);
});

test("a damaged copy left by a killed first copy is made again when the step runs again", async (t) => {
	const fixture = await lostFixture(t);
	const { env, db, stores, headers, altering, failing, originals, listed, work, copyOf, setTime } = fixture;
	headers.backups = () => ({});
	altering.backups = (key) => key.endsWith(FILE);
	failing.backups = (_key, method) => method === "DELETE";
	const id = await lib.createBackupRecord(env, "manual", "owner");
	await lib.runDatabaseBackup(env, id);
	const prepare = db.prepare.bind(db);
	let killed = false;
	const mock = t.mock.method(db, "prepare", (sql) => {
		if (
			!killed &&
			/UPDATE backups SET objects_cursor = \?, objects_status = \?/.test(sql) &&
			[...stores.backups.keys()].some((key) => key.endsWith(`/files/${FILE}`))
		) {
			killed = true;
			throw new Error("killed");
		}
		return prepare(sql);
	});
	await assert.rejects(work(), /killed/);
	assert.ok(killed);
	mock.mock.restore();
	altering.backups = never;
	failing.backups = never;
	setTime(Date.now() + 11 * MINUTE);
	await lib.processBackupObjectsMessage(env, { kind: "backup.objects.copy", backupId: id, step: 1 });
	await work();
	assert.equal(text(stores.backups.get(copyOf(id, FILE))), text(originals.get(FILE)));
	assert.equal((await listed(id)).completeness, "complete");
});

test("opaque 32-hex ETags that are not the content MD5: copies and restores still work for each store", async (t) => {
	const opaque = (bytes) => md5(`not the bytes ${text(bytes)}`);
	for (const [name, mail, backups, unchecked] of [
		["mail store", opaque, md5, FILES],
		["backup store", md5, opaque, undefined],
		["both stores", opaque, opaque, undefined],
	]) {
		await t.test(name, async (t) => {
			const fixture = await lostFixture(t);
			const { stores, originals, etags, row, listed, backUp, restore } = fixture;
			etags.mail = mail;
			etags.backups = backups;
			const id = await backUp();
			assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
			assert.equal((await listed(id)).completeness, "complete");
			stores.mail.clear();
			const result = await restore(id);
			assert.deepEqual([result.restored, result.failed, result.unchecked], [FILES, 0, unchecked]);
			for (const [key, bytes] of originals) assert.equal(text(stores.mail.get(key)), text(bytes), key);
		});
	}
});

test("a rebuild that learns two sizes from two old parts finishes and makes both copies again", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, headers, etags, failing, originals, row, listed, backUp, retry, damage, copyOf } = fixture;
	headers.backups = () => ({});
	etags.backups = (bytes) => `${md5(bytes)}-1`;
	failing.mail = (key) => key === rawKey(44);
	const id = await backUp();
	failing.mail = never;
	stores.backups.set(copyOf(id, rawKey(1)), encode("raw"));
	stores.backups.set(copyOf(id, rawKey(40)), encode("raw"));
	damage(id, rawKey(30));
	await retry(id);
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal((await listed(id)).completeness, "complete");
	assert.equal(text(stores.backups.get(copyOf(id, rawKey(1)))), text(originals.get(rawKey(1))));
	assert.equal(text(stores.backups.get(copyOf(id, rawKey(40)))), text(originals.get(rawKey(40))));
});

test("a first copy killed after writing a good copy: an original that cannot be read leaves it unchecked, not refused", async (t) => {
	const fixture = await lostFixture(t);
	const { env, db, stores, etags, headers, failing, originals, row, listed, work, copyOf, cursor, setTime } = fixture;
	etags.mail = encrypted;
	etags.backups = md5;
	headers.backups = () => ({});
	const id = await lib.createBackupRecord(env, "manual", "owner");
	await lib.runDatabaseBackup(env, id);
	const prepare = db.prepare.bind(db);
	let killed = false;
	const mock = t.mock.method(db, "prepare", (sql) => {
		if (
			!killed &&
			/UPDATE backups SET objects_cursor = \?, objects_status = \?/.test(sql) &&
			[...stores.backups.keys()].some((key) => key.endsWith(`/files/${FILE}`))
		) {
			killed = true;
			throw new Error("killed");
		}
		return prepare(sql);
	});
	await assert.rejects(work(), /killed/);
	assert.ok(killed);
	mock.mock.restore();
	failing.mail = (key, method) => method === "GET" && key === FILE;
	setTime(Date.now() + 11 * MINUTE);
	await lib.processBackupObjectsMessage(env, { kind: "backup.objects.copy", backupId: id, step: 1 });
	await work();
	assert.equal(text(stores.backups.get(copyOf(id, FILE))), text(originals.get(FILE)));
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal((await listed(id)).objectsUnchecked, 1);
	assert.equal((await listed(id)).completeness, "unknown");
	assert.equal(cursor(id).refused, undefined);
});

test("a copy whose target read-back fails once is accepted when both sides read back as the same bytes", async (t) => {
	const fixture = await lostFixture(t);
	const { stores, originals, etags, failing, requests, writes, row, listed, backUp, copyOf } = fixture;
	etags.mail = encrypted;
	etags.backups = md5;
	let reads = 0;
	failing.backups = (key, method) => method === "GET" && key.endsWith(`/files/${FILE}`) && reads++ === 0;
	const id = await backUp();
	assert.ok(reads >= 1);
	assert.equal(
		writes.filter((entry) => entry.startsWith("backups/") && entry.endsWith(`/files/${FILE}`)).length,
		1,
		"the copy was accepted, not refused and copied again",
	);
	assert.equal(
		requests.filter((request) => /^backups DELETE .*\/files\//.test(request)).length,
		0,
		"nothing was removed",
	);
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal((await listed(id)).completeness, "complete");
	assert.equal(text(stores.backups.get(copyOf(id, FILE))), text(originals.get(FILE)));
});
