import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

const { deleteObjectsMessages, isDeleteObjectsMessage, learnRestMessage, isLearnRestMessage } = await bundleModules(
	"kite-storage-outage-messages-",
	[
		["deleteObjectsMessages, isDeleteObjectsMessage", "src/lib/email/object-deletes-utils.ts"],
		["learnRestMessage, isLearnRestMessage", "src/lib/spam/learn-later-utils.ts"],
	],
);
const SINCE = 1_800_000_000_000;

test("the files to delete later are split into messages of at most a hundred keys, none lost", () => {
	const keys = Array.from({ length: 250 }, (_, index) => `attachments/m/${index}`);
	const messages = deleteObjectsMessages({ keys, stores: ["store-a"] }, SINCE);
	assert.deepEqual(
		messages.map((message) => message.keys.length),
		[100, 100, 50],
	);
	assert.deepEqual(
		messages.flatMap((message) => message.keys),
		keys,
	);
	for (const message of messages) {
		assert.ok(isDeleteObjectsMessage(message));
		assert.deepEqual([message.stores, message.since], [["store-a"], SINCE]);
	}
	assert.deepEqual(deleteObjectsMessages({ keys: [], stores: [] }, SINCE), []);
});

test("long keys make smaller messages, so each fits in the queue", () => {
	const keys = Array.from({ length: 90 }, (_, index) => `${index}-`.padEnd(1_000, "x"));
	const messages = deleteObjectsMessages({ keys, stores: [] }, SINCE);
	assert.deepEqual(
		messages.map((message) => message.keys.length),
		[40, 40, 10],
	);
	for (const message of messages) assert.ok(JSON.stringify(message).length < 128 * 1024);
	const single = "y".repeat(50_000);
	assert.deepEqual(
		deleteObjectsMessages({ keys: [single, "b"], stores: [] }, SINCE).map((message) => message.keys),
		[[single], ["b"]],
	);
});

test("each kind of queue message is known by its own shape only", () => {
	const [remove] = deleteObjectsMessages({ keys: ["a"], stores: [] }, SINCE);
	const learn = learnRestMessage("m1", SINCE);
	assert.ok(isLearnRestMessage(learn));
	assert.deepEqual([learn.messageId, learn.since], ["m1", SINCE]);
	for (const other of [null, undefined, "text", {}, learn, { ...remove, keys: "a" }, { ...remove, stores: null }])
		assert.equal(isDeleteObjectsMessage(other), false);
	assert.equal(isDeleteObjectsMessage({ ...remove, since: "now" }), false);
	for (const other of [null, undefined, "text", {}, remove, { ...learn, messageId: 1 }, { ...learn, since: null }])
		assert.equal(isLearnRestMessage(other), false);
});
