import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

// An account switch keeps the page: an answer the previous account asked for may still arrive afterwards. It must
// never be kept in the detail cache, nor be shared with a request the next account makes.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = makeBundleDirectory("kite-reader-session-cache-");
after(() => rmSync(directory, { recursive: true, force: true }));

const storage = new Map();
globalThis.window = globalThis.window ?? { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} };
globalThis.localStorage = {
	getItem: (key) => (storage.has(key) ? storage.get(key) : null),
	setItem: (key, value) => storage.set(key, String(value)),
	removeItem: (key) => storage.delete(key),
};
const switchTo = (userId) => storage.set("kite-session-user", userId);

/** Every fetch waits until the test answers it, so an answer can arrive after a switch. */
const pending = [];
globalThis.fetch = (input) =>
	new Promise((resolve) => {
		const url = String(input);
		pending.push({ url, answer: (body) => resolve(new Response(JSON.stringify(body), { status: 200 })) });
	});
const answer = async (index, body) => {
	pending[index].answer(body);
	// Lets the response and the cache write settle.
	for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve));
};

await build({
	stdin: {
		contents: `
			export * from "./src/lib/messages/detail-cache.ts";
			export { fetchReaderThread, warmReaderThread } from "./src/components/messages/reader-thread.ts";
		`,
		resolveDir: root,
		sourcefile: "reader-session-cache-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	absWorkingDir: root,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
});
const cache = await import(pathToFileURL(join(directory, "entry.mjs")).href);

const detail = (id, subject) => ({
	message: { id, subject, read: false },
	body: { textBody: subject, htmlBody: null },
	attachments: [],
});

beforeEach(() => {
	pending.length = 0;
	cache.clearMessageDetailCache();
	switchTo("owner");
});

test("a detail the previous account asked for is not kept after a switch", async () => {
	const ownerRequest = cache.fetchCachedMessageDetail("m-1");
	switchTo("delegate");
	cache.clearMessageDetailCache();
	// The delegate's own request is not the owner's request still in flight.
	const delegateRequest = cache.fetchCachedMessageDetail("m-1");
	assert.equal(pending.length, 2);

	await answer(0, detail("m-1", "Owner's answer"));
	assert.equal((await ownerRequest).message.subject, "Owner's answer");
	assert.equal(cache.getCachedMessageDetail("m-1"), undefined);

	await answer(1, detail("m-1", "Delegate's answer"));
	assert.equal((await delegateRequest).message.subject, "Delegate's answer");
	assert.equal(cache.getCachedMessageDetail("m-1").message.subject, "Delegate's answer");
});

test("the reader keeps a detail only for the account that asked for it", () => {
	cache.rememberMessageDetail("m-2", detail("m-2", "Asked by the owner"), "owner");
	assert.equal(cache.getCachedMessageDetail("m-2").message.subject, "Asked by the owner");
	switchTo("delegate");
	cache.clearMessageDetailCache();
	cache.rememberMessageDetail("m-2", detail("m-2", "Asked by the owner"), "owner");
	assert.equal(cache.getCachedMessageDetail("m-2"), undefined);
});

test("the reader's thread request is shared within an account and never across a switch", async () => {
	cache.warmReaderThread("m-3");
	const owner = cache.fetchReaderThread("m-3");
	assert.equal(cache.fetchReaderThread("m-3"), owner);
	assert.equal(pending.length, 1);
	switchTo("delegate");
	const delegate = cache.fetchReaderThread("m-3");
	assert.notEqual(delegate, owner);
	assert.equal(pending.length, 2);
	await answer(0, { threadId: null, messages: [] });
	await answer(1, { threadId: null, messages: [] });
	await Promise.all([owner, delegate]);
});

test("a read that did not land leaves the server's answer in charge", () => {
	cache.rememberMessageDetail("m-4", detail("m-4", "Read me"), "owner");
	cache.setCachedMessageRead("m-4", true);
	assert.equal(cache.withLocalRead("m-4", detail("m-4", "Answer from before the click")).message.read, true);
	cache.revertCachedMessageRead("m-4");
	assert.equal(cache.getCachedMessageDetail("m-4").message.read, false);
	// No override is left: an answer saying read (from a later mark-read) is shown as it is.
	const answered = { ...detail("m-4", "Later answer"), message: { id: "m-4", subject: "Later answer", read: true } };
	assert.equal(cache.withLocalRead("m-4", answered).message.read, true);
});

test("snoozing and waking a message change the snooze in the cached detail", () => {
	cache.rememberMessageDetail("m-3", detail("m-3", "Snoozed"), "owner");
	for (const snoozedUntil of ["2027-01-01T00:00:00.000Z", null, "2027-02-01T00:00:00.000Z"]) {
		cache.setCachedMessageSnooze("m-3", snoozedUntil);
		assert.equal(cache.getCachedMessageDetail("m-3").message.snoozedUntil, snoozedUntil);
	}
	cache.setCachedMessageSnooze("never-opened", null);
	assert.equal(cache.getCachedMessageDetail("never-opened"), undefined);
});
