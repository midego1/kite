import assert from "node:assert/strict";
import test from "node:test";
import { FILES, lib, md5, MINUTE, outageFixture, rawKey, START } from "./support/backup-outage.mjs";

/** A copy the backup refused because the store kept other bytes: it is in no backup, whatever happens afterwards. */

const BAD = rawKey(7);
const always = () => true;
const never = () => false;
const text = (bytes) => new TextDecoder().decode(bytes);
const totals = (row) => [row.objects_status, row.objects_count, row.objects_failed, row.objects_missing];

/** Mail and Backups in stores with MD5 ETags; the Backups store alters `inbound/07.eml` on its way in. */
async function refusedFixture(t) {
	const fixture = await outageFixture(t);
	const { env, stores, etags, altering, row, work, copied } = fixture;
	etags.mail = md5;
	etags.backups = md5;
	altering.backups = (key) => key.endsWith(`/files/${BAD}`);
	const copyOf = (id) => copied(id).find((key) => key.endsWith(BAD));
	/** Loses every original and restores the backup. */
	const restore = async (id) => {
		stores.mail.clear();
		lib.clearStorageConfigCache();
		assert.equal(await lib.startBackupObjectsRestore(env, id), "started");
		await work();
		return JSON.parse(row(id).objects_restore);
	};
	const retry = async (id) => {
		lib.clearStorageConfigCache();
		assert.equal(await lib.retryBackupObjectsCopy(env, id), true);
		await work();
	};
	/** Damages the part that names the file, so that Retry makes the list again. */
	const damage = (id) => {
		const part = [...stores.backups.keys()].find(
			(key) => key.includes(`-${id}/manifest/`) && text(stores.backups.get(key)).includes(BAD),
		);
		stores.backups.set(part, new TextEncoder().encode("{"));
	};
	return { ...fixture, copyOf, restore, retry, damage };
}

function assertLeftOut({ stores }, result) {
	assert.equal(result.restored, FILES - 1);
	assert.equal(stores.mail.has(BAD), false, "the altered bytes are not put back as the mail");
}

/** The delete reaches the store or not; either way the backup does not hear that it worked. */
const DELETES = {
	"the delete works": () => {},
	"the delete fails": ({ failing }) => {
		failing.backups = (_key, method) => method === "DELETE";
	},
};

for (const [name, prepare] of Object.entries(DELETES)) {
	// Once the original is gone: what is left of a copy that could not be removed is said to be found, not gone.
	const withoutOriginal = name === "the delete works" ? [0, 1] : [1, 0];

	test(`${name}: a refused copy is not counted while Mail is out of reach`, async (t) => {
		const fixture = await refusedFixture(t);
		const { down, row, listed, backUp, copyOf, restore } = fixture;
		prepare(fixture);
		down.mail = (now) => now > START + MINUTE;
		const id = await backUp();
		assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
		assert.equal((await listed(id)).completeness, "incomplete");
		assert.equal(!!copyOf(id), name === "the delete fails");
		down.mail = never;
		assertLeftOut(fixture, await restore(id));
	});

	test(`${name}: a refused copy is not counted once the original is gone`, async (t) => {
		const fixture = await refusedFixture(t);
		const { stores, row, backUp, work, restore } = fixture;
		prepare(fixture);
		const id = await backUp(START + MINUTE);
		assert.deepEqual(totals(row(id)), ["copying", FILES - 1, 1, 0]);
		stores.mail.delete(BAD);
		await work();
		assert.deepEqual(totals(row(id)), ["completed", FILES - 1, ...withoutOriginal]);
		assertLeftOut(fixture, await restore(id));
	});

	test(`${name}: a refused copy is not restored when the original is lost later`, async (t) => {
		const fixture = await refusedFixture(t);
		const { row, backUp, restore } = fixture;
		prepare(fixture);
		const id = await backUp();
		assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
		assertLeftOut(fixture, await restore(id));
		assertLeftOut(fixture, await restore(id));
	});

	test(`${name}: making a damaged list again does not bring a refused copy back`, async (t) => {
		const fixture = await refusedFixture(t);
		const { stores, down, row, backUp, restore, retry, damage } = fixture;
		prepare(fixture);
		const id = await backUp();
		damage(id);
		down.mail = always;
		await retry(id);
		assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
		down.mail = never;
		// The restore takes the cursor over; what it knew still holds for the next Retry.
		const originals = new Map(stores.mail);
		assertLeftOut(fixture, await restore(id));
		for (const [key, bytes] of originals) if (key !== BAD) stores.mail.set(key, bytes);
		damage(id);
		await retry(id);
		assert.deepEqual(totals(row(id)), ["completed", FILES - 1, ...withoutOriginal]);
		assertLeftOut(fixture, await restore(id));
	});
}

test("a refused copy counts again once a later copy was accepted", async (t) => {
	const fixture = await refusedFixture(t);
	const { stores, originals, altering, row, backUp, restore, retry } = fixture;
	DELETES["the delete fails"](fixture);
	const id = await backUp();
	assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
	altering.backups = never;
	await retry(id);
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	const result = await restore(id);
	assert.deepEqual([result.restored, result.failed], [FILES, 0]);
	assert.equal(text(stores.mail.get(BAD)), text(originals.get(BAD)));
});

test("a refusal is remembered when the step that made it cannot write its list", async (t) => {
	const fixture = await refusedFixture(t);
	const { failing, stores, row, backUp, work, restore } = fixture;
	// Everything but the copies themselves is refused, so the step is run again five minutes later.
	failing.backups = (key, method) =>
		method === "DELETE" || (method === "PUT" && key.includes("/manifest/") && Date.now() < START + MINUTE);
	const id = await backUp(START + MINUTE);
	stores.mail.delete(BAD);
	await work();
	assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
	assertLeftOut(fixture, await restore(id));
});

test("more refused copies than Kite remembers: none that the list does not name is trusted", async (t) => {
	const fixture = await refusedFixture(t);
	const { failing, altering, down, row, backUp, restore } = fixture;
	altering.backups = (key) => key.includes("/files/inbound/");
	failing.backups = (_key, method) => method === "DELETE";
	const id = await backUp(START + MINUTE);
	const run = JSON.parse(row(id).objects_cursor);
	assert.equal(run.refused.length, FILES - 2);
	assert.equal(
		lib.refuseCopy(
			Array.from({ length: 200 }, (_, index) => `inbound/${index}`),
			BAD,
		),
		true,
	);
	fixture.db.db
		.prepare("UPDATE backups SET objects_cursor = ? WHERE id = ?")
		.run(JSON.stringify({ ...run, refused: true }), id);
	down.mail = always;
	lib.clearStorageConfigCache();
	await fixture.work();
	assert.deepEqual(totals(row(id)), ["completed", 2, FILES - 2, 0]);
	down.mail = never;
	assert.equal((await restore(id)).restored, 2);
});

test("a backup from before this was remembered: what its list says failed is not taken from its folder", async (t) => {
	const fixture = await refusedFixture(t);
	const { db, stores, row, backUp, restore, retry } = fixture;
	const id = await backUp();
	const prefix = row(id).objects_prefix;
	const asBefore = () => {
		stores.backups.set(`${prefix}files/${BAD}`, new TextEncoder().encode("XXXXXXXXXX"));
		const { exactAt: _exact, refused: _refused, ...run } = JSON.parse(row(id).objects_cursor);
		db.db.prepare("UPDATE backups SET objects_cursor = ? WHERE id = ?").run(JSON.stringify(run), id);
	};
	asBefore();
	const originals = new Map(stores.mail);
	assertLeftOut(fixture, await restore(id));
	for (const [key, bytes] of originals) if (key !== BAD) stores.mail.set(key, bytes);
	await retry(id);
	assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
	assertLeftOut(fixture, await restore(id));
});

test("a store whose ETags say nothing of the bytes: the copies are read back, and only a wrong one is refused", async (t) => {
	// Like SSE-KMS: 32 hex characters that are no hash of what was sent.
	const encrypted = (bytes) => md5(`another key ${text(bytes)}`);
	const withKms = (metadata) => ({ ...metadata, "x-amz-server-side-encryption": "aws:kms" });
	for (const name of ["mail", "backups"]) {
		await t.test(name, async (t) => {
			const fixture = await refusedFixture(t);
			const { stores, originals, etags, altering, row, listed, backUp, restore, retry } = fixture;
			etags[name] = encrypted;
			fixture.headers[name] = withKms;
			const id = await backUp();
			assert.deepEqual(totals(row(id)), ["completed", FILES - 1, 1, 0]);
			altering.backups = never;
			await retry(id);
			assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
			assert.equal((await listed(id)).completeness, "complete");
			const result = await restore(id);
			assert.deepEqual([result.restored, result.failed], [FILES, 0]);
			for (const [key, bytes] of originals) assert.equal(text(stores.mail.get(key)), text(bytes));
		});
	}
});

test("a restore whose upload is altered does not leave the wrong bytes as the mail", async (t) => {
	const fixture = await refusedFixture(t);
	const { stores, originals, altering, backUp, restore } = fixture;
	altering.backups = never;
	const id = await backUp();
	altering.mail = (key) => key === BAD;
	const result = await restore(id);
	assert.deepEqual([result.restored, result.failed], [FILES - 1, 1]);
	assert.equal(stores.mail.has(BAD), false);
	altering.mail = never;
	assert.equal((await restore(id)).failed, 0);
	assert.equal(text(stores.mail.get(BAD)), text(originals.get(BAD)));
});

test("list entries without a readable key do not keep the backup incomplete while every file is there", async (t) => {
	const { env, stores, altering, failing, row, listed, backUp, retry, restore } = await refusedFixture(t);
	altering.backups = never;
	failing.mail = (key) => key === rawKey(44);
	const id = await backUp();
	const part = `${row(id).objects_prefix}manifest/000001.json`;
	const value = JSON.parse(text(stores.backups.get(part)));
	value.objects.splice(0, 7, null, { key: "??" }, null, null, null, null, null);
	stores.backups.set(part, new TextEncoder().encode(JSON.stringify(value)));
	failing.mail = never;
	await retry(id);
	assert.deepEqual(totals(row(id)), ["completed", FILES, 0, 0]);
	assert.equal((await listed(id)).completeness, "complete");
	assert.equal(await lib.retryBackupObjectsCopy(env, id), false);
	const result = await restore(id);
	assert.deepEqual([result.restored, result.failed], [FILES, 0]);
});
