import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

// Opening a message is a change of address inside its folder's layout, and the reader builds the open message from
// the one thread request (tests/parallel-loaders.test.mjs compares that with the detail call against a database).

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = makeBundleDirectory("kite-reader-client-open-");
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export * from "./src/components/messages/client-message-open-utils.ts";
			export * from "./src/components/messages/reader-thread-utils.ts";
		`,
		resolveDir: root,
		sourcefile: "reader-client-open-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	absWorkingDir: root,
	platform: "node",
	format: "esm",
	sourcemap: "inline",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
});
const reader = await import(pathToFileURL(join(directory, "entry.mjs")).href);

test("the folder layout draws its list and the messages under it, and nothing else", () => {
	for (const href of ["/inbox", "/inbox?via=acc", "/inbox/msg_1", "/inbox/msg_1?via=acc", "/inbox/msg_1#top"])
		assert.equal(reader.drawnByListLayout(href, "/inbox"), true, href);
	for (const href of ["/inbox/", "/inbox/msg_1/original", "/inboxes", "/sent/msg_1", "/drafts/msg_1", "/settings"])
		assert.equal(reader.drawnByListLayout(href, "/inbox"), false, href);
	assert.equal(reader.drawnByListLayout("/folders/f-1/msg_1", "/folders/f-1"), true);
	assert.equal(reader.drawnByListLayout("/folders/f-2/msg_1", "/folders/f-1"), false);
});

test("the message an address opens in its folder layout", () => {
	assert.equal(reader.openedMessageId("/inbox/msg_1?via=acc#top", "/inbox"), "msg_1");
	assert.equal(reader.openedMessageId("/folders/f-1/msg_2", "/folders/f-1"), "msg_2");
	for (const href of ["/inbox", "/inbox/", "/inbox?via=acc", "/inbox/msg_1/original", "/sent/msg_1"])
		assert.equal(reader.openedMessageId(href, "/inbox"), null, href);
});

const row = (id, extra = {}) => ({
	id,
	subject: `Subject ${id}`,
	status: "received",
	textBody: `Text ${id}`,
	htmlBody: null,
	attachments: [{ id: `att-${id}`, filename: "a.pdf" }],
	...extra,
});
const opened = { spoofedContact: null, unsubscribeUrl: "https://list.test/u", mailingList: { id: "list.test" } };

test("the reader's message comes from the thread response, as the detail call answered it", () => {
	const response = { threadId: "th", messages: [row("m-1"), row("m-2")], opened };
	const detail = reader.detailFromThread("m-2", response);
	assert.equal(detail.message.id, "m-2");
	assert.equal(detail.message.textBody, "Text m-2");
	assert.equal("attachments" in detail.message, false);
	assert.equal(detail.message.spoofedContact, null);
	assert.equal("sendState" in detail.message, false);
	assert.deepEqual(detail.body, { textBody: "Text m-2", htmlBody: null });
	assert.deepEqual(detail.attachments, [{ id: "att-m-2", filename: "a.pdf" }]);
	assert.equal(detail.unsubscribeUrl, "https://list.test/u");
	assert.deepEqual(detail.mailingList, { id: "list.test" });

	// The state of a send and a matched display name go onto the message; a message the conversation leaves out
	// comes on its own.
	const sendState = { status: "failed" };
	const own = reader.detailFromThread("m-3", {
		threadId: "th",
		messages: [row("m-1")],
		opened: { ...opened, spoofedContact: true, sendState, message: row("m-3", { status: "trash" }) },
	});
	assert.deepEqual([own.message.status, own.message.spoofedContact, own.message.sendState], ["trash", true, sendState]);
});

test("without the rest of the message the reader asks the detail call instead", () => {
	assert.equal(reader.detailFromThread("m-1", { threadId: "th", messages: [row("m-1")] }), null);
	assert.equal(reader.detailFromThread("m-9", { threadId: "th", messages: [row("m-1")], opened }), null);
	assert.equal(reader.detailFromThread("m-1", { threadId: "th", opened }), null);
});

test("a message in no conversation lists none around it", () => {
	assert.deepEqual(
		reader.conversationOf({ threadId: "th", messages: [row("m-1")] }).map((message) => message.id),
		["m-1"],
	);
	assert.deepEqual(reader.conversationOf({ threadId: "th" }), []);
	assert.deepEqual(reader.conversationOf({ threadId: null, messages: [row("m-1")] }), []);
	assert.deepEqual(reader.conversationOf(null), []);
});
