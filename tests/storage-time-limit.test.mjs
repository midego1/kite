import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

const {
	reachObject,
	reachObjectOnly,
	foundOrGone,
	removeFromStore,
	createStorageRouter,
	StorageOutOfReachError,
	ObjectUnreadableError,
	AwsError,
	digestOf,
} = await bundleModules("kite-storage-time-limit-", [
	[
		"reachObject, reachObjectOnly, foundOrGone, removeFromStore, StorageOutOfReachError, ObjectUnreadableError",
		"src/lib/storage/out-of-reach.ts",
	],
	["createStorageRouter", "src/lib/storage/router.ts"],
	["AwsError", "src/lib/aws/client.ts"],
	["digestOf", "src/lib/backups/objects-check.ts"],
]);
const KEY = "inbound/one.eml";
const never = () => new Promise(() => {});
const settled = () => new Promise((resolve) => setImmediate(resolve));
const failWith = (status) => async () => {
	throw new AwsError("An invented failure", status, "Invented");
};

for (const [name, reach, status] of [
	["reachObject", reachObject, 500],
	["reachObjectOnly", reachObjectOnly, 503],
])
	test(`${name}: a lookup without an answer ends after fifteen seconds, as out of reach and never as gone`, async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		let outcome = "waiting";
		const read = reach({ head: never }, KEY, failWith(status)).then(
			(value) => (outcome = value),
			(error) => (outcome = error),
		);
		await settled();
		t.mock.timers.tick(14_999);
		await settled();
		assert.equal(outcome, "waiting");
		t.mock.timers.tick(1);
		await read;
		assert.ok(outcome instanceof StorageOutOfReachError, String(outcome));
	});

test("a lookup that answers in time is the answer, and leaves no timer behind", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const clear = t.mock.method(globalThis, "clearTimeout");
	await assert.rejects(reachObject({ head: async () => null }, KEY, failWith(500)), ObjectUnreadableError);
	assert.equal(clear.mock.callCount(), 2);
});

test("a file that comes after its time is let go of, so its connection does not stay open", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let arrive;
	const get = () => new Promise((resolve) => (arrive = resolve));
	const digest = digestOf({ store: { bucket: { get } }, head: { size: 3 } }, KEY);
	await settled();
	t.mock.timers.tick(30_000);
	assert.equal(await digest, null);
	let cancelled = false;
	arrive({ size: 3, body: new ReadableStream({ cancel: () => void (cancelled = true) }) });
	await settled();
	assert.equal(cancelled, true);
});

/** Lets `ms` pass in small steps, so that what starts meanwhile gets its own time too. */
async function pass(t, ms, step = 250) {
	for (let passed = 0; passed < ms; passed += step) {
		await settled();
		t.mock.timers.tick(step);
	}
	await settled();
}

/** A store that answers every lookup after `ms`, and whose first read fails. */
function slowStore(ms) {
	let reads = 0;
	return {
		head: () => new Promise((resolve) => setTimeout(() => resolve(null), ms)),
		get: async () => {
			if (reads++) return "content";
			throw new AwsError("An invented failure", 500, "InternalError");
		},
	};
}
const withoutStores = {
	prepare: () => ({ bind: () => ({ first: async () => null }), all: async () => ({ results: [] }) }),
};
const READERS = {
	"reading a mail": (bucket) => createStorageRouter({ BUCKET: bucket, DB: withoutStores }).get(KEY),
	foundOrGone: (bucket) => foundOrGone({ BUCKET: bucket }, KEY, () => reachObject(bucket, KEY, () => bucket.get(KEY))),
	reachObjectOnly: (bucket) => reachObjectOnly(bucket, KEY, () => bucket.get(KEY)),
};
for (const [name, read] of Object.entries(READERS))
	for (const ms of [3500, 10_000])
		test(`${name}: a store that needs ${ms / 1000} s for a lookup is slow, not out of reach`, async (t) => {
			t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
			const outcome = read(slowStore(ms)).catch((error) => error);
			await pass(t, ms + 500);
			assert.equal(await outcome, "content");
		});

/** Reads `count` files one after another, and answers how long that took and what each said. */
async function readMany(t, bucket, count) {
	const outcomes = [];
	const started = Date.now();
	let ended = null;
	const all = (async () => {
		for (let index = 0; index < count; index++)
			outcomes.push(
				await reachObject(bucket, `inbound/${index}.eml`, failWith(500)).catch((error) => error.constructor.name),
			);
		ended = Date.now();
	})();
	while (ended === null) await pass(t, 250);
	await all;
	return { outcomes, seconds: (ended - started) / 1000 };
}

test("many files on a store that hangs: only the first lookup gets its full time", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const { outcomes, seconds } = await readMany(t, { head: never }, 20);
	assert.deepEqual(outcomes, Array(20).fill("StorageOutOfReachError"));
	assert.ok(seconds <= 15 + 19 + 1, `took ${seconds} s`);
});

test("a store that answers again, however late, gets its full time again; another store never lost it", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	let ms = 16_000;
	const store = { head: () => new Promise((resolve) => setTimeout(() => resolve(null), ms)) };
	assert.deepEqual((await readMany(t, store, 1)).outcomes, ["StorageOutOfReachError"]);
	ms = 10_000;
	assert.deepEqual((await readMany(t, slowStore(ms), 1)).outcomes, ["ObjectUnreadableError"]);
	await pass(t, 1000);
	assert.deepEqual((await readMany(t, store, 1)).outcomes, ["ObjectUnreadableError"]);
});

test("the queue that deletes files keeps its own time: this limit does not cut its lookup", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const bucket = { head: () => new Promise((resolve) => setTimeout(() => resolve(null), 40_000)) };
	const removed = removeFromStore(
		bucket,
		["one", "refused", "two"],
		(key) => key,
		async (keys, onDeleted) => {
			for (const key of keys) {
				if (key === "refused") throw new AwsError("An invented failure", 500, "InternalError");
				onDeleted(key);
			}
		},
	);
	await pass(t, 41_000);
	assert.deepEqual((await removed).left, ["refused"]);
});
