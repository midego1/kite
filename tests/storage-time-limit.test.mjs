import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

const { reachObject, reachObjectOnly, StorageOutOfReachError, ObjectUnreadableError, AwsError, digestOf } =
	await bundleModules("kite-storage-time-limit-", [
		["reachObject, reachObjectOnly, StorageOutOfReachError, ObjectUnreadableError", "src/lib/storage/out-of-reach.ts"],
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
	test(`${name}: a lookup without an answer ends after three seconds, as out of reach and never as gone`, async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		let outcome = "waiting";
		const read = reach({ head: never }, KEY, failWith(status)).then(
			(value) => (outcome = value),
			(error) => (outcome = error),
		);
		await settled();
		t.mock.timers.tick(2999);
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
