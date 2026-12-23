import assert from "node:assert/strict";
import test from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { bundleModules } from "./support/modules-bundle.mjs";

// Conversations kept in the local copy: what may be kept, for whom, how many, what an action does to them and that
// every way the copy ends takes them along. Every test starts in an empty browser; all mail is invented.
const stored = new Map();
globalThis.localStorage = {
	getItem: (key) => stored.get(key) ?? null,
	setItem: (key, value) => stored.set(key, String(value)),
	removeItem: (key) => stored.delete(key),
};
globalThis.window = new EventTarget();
window.location = { pathname: "/inbox", assign() {} };
globalThis.location = window.location;
globalThis.indexedDB = new IDBFactory();

/** What the server answers for a message's conversation; `user` is whose session the cookie is. */
let server = { status: 200, body: null, user: "user_a", headers: {}, gate: null };
globalThis.fetch = async (url) => {
	const { status, body, user, headers, gate } = server;
	if (gate) await gate;
	if (String(url) === "/api/auth/me") return Response.json({ user: { id: user } });
	return Response.json(body ?? { error: "Not found" }, {
		status,
		headers: { ...(status === 200 && user ? { "X-Kite-User": user } : {}), ...headers },
	});
};

const {
	CONVERSATION_COPY_MAX,
	CONVERSATION_COPY_MAX_LENGTH,
	CONVERSATION_COPY_MAX_TOTAL,
	isUsableConversation,
	nextConversationRecords,
	LOCAL_COPY_CONVERSATIONS,
	LOCAL_COPY_DB,
	LOCAL_COPY_KEPT_KEY,
	LOCAL_COPY_MAX_AGE_MS,
	LOCAL_COPY_SETTING_KEY,
	LOCAL_COPY_WIPING,
	localCopyKey,
	keptConversation,
} = await bundleModules("kite-conversation-copy-utils-", [
	[
		"CONVERSATION_COPY_MAX, CONVERSATION_COPY_MAX_LENGTH, CONVERSATION_COPY_MAX_TOTAL, isUsableConversation, nextConversationRecords",
		"src/lib/local-copy/conversation-copy-utils.ts",
	],
	[
		"LOCAL_COPY_CONVERSATIONS, LOCAL_COPY_DB, LOCAL_COPY_KEPT_KEY, LOCAL_COPY_MAX_AGE_MS, LOCAL_COPY_SETTING_KEY, LOCAL_COPY_WIPING, localCopyKey",
		"src/lib/local-copy/local-copy-utils.ts",
	],
	["keptConversation", "src/components/messages/reader-thread-copy-utils.ts"],
]);
const {
	confirmLocalCopyUser,
	forgetConversations,
	localCopySettled,
	patchKeptMessages,
	readKeptConversation,
	saveLocalAnswer,
	setLocalCopy,
	wipeLocalCopy,
	fetchReaderThread,
	keptReaderThread,
	refetchConversation,
	warmNeighbourThread,
	clearMessageDetailCache,
	setCachedMessageRead,
	settleTabAccount,
	clearClientSessionKey,
	fetchAuthMe,
} = await bundleModules(
	"kite-conversation-copy-",
	[
		[
			"confirmLocalCopyUser, forgetConversations, localCopySettled, patchKeptMessages, readKeptConversation, saveLocalAnswer, setLocalCopy, wipeLocalCopy",
			"src/lib/local-copy/local-copy.ts",
		],
		[
			"fetchReaderThread, keptReaderThread, refetchConversation, warmNeighbourThread",
			"src/components/messages/reader-thread.ts",
		],
		["clearMessageDetailCache, setCachedMessageRead", "src/lib/messages/detail-cache.ts"],
		["settleTabAccount", "src/lib/auth/tab-account.ts"],
		["clearClientSessionKey", "src/lib/auth/client.ts"],
		["fetchAuthMe", "src/lib/auth/me-client.ts"],
	],
	{ sourcemap: false },
);

const SESSION_KEY = "kite-session-user";
const NOW = 1_800_000_000_000;

const message = (id, extra = {}) => ({
	id,
	mailboxId: "mb_1",
	status: "received",
	direction: "inbound",
	read: false,
	starred: false,
	snoozedUntil: null,
	fromAddr: "sender@example.com",
	subject: `Subject ${id}`,
	textBody: `Body of ${id}`,
	htmlBody: null,
	attachments: [],
	bccAddr: null,
	spamSignals: null,
	spamScore: 3,
	rawR2Key: "raw/key",
	...extra,
});
const answerOf = (messages, opened = {}) => ({
	threadId: "t1",
	messages,
	opened: { spoofedContact: null, unsubscribeUrl: null, mailingList: null, ...opened },
});

async function freshBrowser({ user = "user_a", on = true } = {}) {
	await localCopySettled();
	await wipeLocalCopy(true);
	stored.clear();
	globalThis.indexedDB = new IDBFactory();
	clearMessageDetailCache();
	server = { status: 200, body: null, user, headers: {}, gate: null };
	stored.set(SESSION_KEY, user);
	confirmLocalCopyUser(user);
	settleTabAccount(user);
	if (on) stored.set(LOCAL_COPY_SETTING_KEY, user);
}

/** Opens a message as the reader does, with the server answering `body`, and waits for the write. */
async function open(id, body = answerOf([message(id)])) {
	server.body = body;
	await fetchReaderThread(id);
	await new Promise((resolve) => setImmediate(resolve));
	await localCopySettled();
}

/** Every kept conversation on disk, or null when there is no database. */
async function onDisk() {
	if (!(await indexedDB.databases()).some(({ name }) => name === LOCAL_COPY_DB)) return null;
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(LOCAL_COPY_DB);
		request.onerror = () => reject(request.error);
		request.onsuccess = () => {
			const all = request.result.transaction(LOCAL_COPY_CONVERSATIONS).objectStore(LOCAL_COPY_CONVERSATIONS).getAll();
			all.onsuccess = () => {
				request.result.close();
				resolve(all.result);
			};
		};
	});
}

const announce = (detail) => window.dispatchEvent(new CustomEvent("kite:messages-changed", { detail }));

test("only settled mail is kept, without the fields that would be missed, and never a file", () => {
	const plain = answerOf([
		message("m1", { attachments: [{ id: "a1", filename: "plan.pdf", size: 9, type: "application/pdf" }] }),
		message("m2", { status: "sent", direction: "outbound" }),
	]);
	const kept = keptConversation("m1", plain);
	assert.deepEqual(
		kept.messages.map(({ id }) => id),
		["m1", "m2"],
	);
	assert.equal(kept.messages[0].textBody, "Body of m1");
	assert.equal(kept.messages[0].attachments[0].filename, "plan.pdf");
	for (const field of ["bccAddr", "spamScore", "spamSignals", "rawR2Key"])
		assert.equal(field in kept.messages[0], false, field);

	// One unsettled message anywhere keeps the conversation out: it would look sent, or still be there.
	for (const status of ["draft", "queued", "sending", "failed", "trash", "spam", "screening", "template"])
		assert.equal(keptConversation("m1", answerOf([message("m1"), message("m2", { status })])), null, status);
	const sendState = { status: "queued", scheduledAt: "2027-01-01T00:00:00Z" };
	assert.equal(keptConversation("m1", answerOf([message("m1", { status: "sent" })], { sendState })), null);
	assert.equal(keptConversation("m1", answerOf([message("m1", { status: "sent", sendState })])), null);
	// A draft opened by itself comes beside the conversation.
	assert.equal(
		keptConversation("d1", answerOf([message("m1")], { message: message("d1", { status: "draft" }) })),
		null,
	);
	// What would be drawn without its warning, or its Bcc line, is not kept either.
	assert.equal(keptConversation("m1", answerOf([message("m1", { bccAddr: "hidden@example.com" })])), null);
	const spamSignals = JSON.stringify([{ id: "dmarc_failed", score: 5, reason: "DMARC failed" }]);
	assert.equal(keptConversation("m1", answerOf([message("m1", { spamSignals })])), null);
	assert.equal(keptConversation("m1", answerOf([message("m1")], { spoofedContact: true })), null);
	// An answer without the opened message.
	assert.equal(keptConversation("m9", answerOf([message("m1")])), null);
	assert.equal(keptConversation("m1", { threadId: null, messages: [message("m1")] }), null);
});

const keep = (id, at = NOW, extra = {}, user = "user_a") => ({
	type: "keep",
	messageId: id,
	user,
	at,
	conversation: keptConversation(id, answerOf([message(id, extra)])),
});

test("a bounded number, length, total size and age, the oldest first out", () => {
	const next = (rows, changes, now = NOW, user = "user_a", build = "b1") =>
		nextConversationRecords(rows, changes, user, build, now);
	const many = next(
		[],
		Array.from({ length: CONVERSATION_COPY_MAX + 5 }, (_, i) => keep(`m${i}`, NOW - i * 1000)),
	);
	assert.equal(many.length, CONVERSATION_COPY_MAX);
	assert.ok(many.some(({ messageIds }) => messageIds[0] === "m0"));
	assert.ok(!many.some(({ messageIds }) => messageIds[0] === `m${CONVERSATION_COPY_MAX}`));

	const long = (length) => ({ htmlBody: "x".repeat(length) });
	assert.equal(next([], [keep("big", NOW, long(CONVERSATION_COPY_MAX_LENGTH))]).length, 0);
	// Grown past the limit since: the shorter answer kept before goes too.
	assert.equal(
		next(next([], [keep("m1")]), [keep("m1", NOW + 1, long(CONVERSATION_COPY_MAX_LENGTH))], NOW + 1).length,
		0,
	);
	const large = next(
		[],
		Array.from({ length: 15 }, (_, i) => keep(`l${i}`, NOW - i, long(CONVERSATION_COPY_MAX_LENGTH - 2000))),
	);
	assert.ok(large.reduce((sum, { body }) => sum + body.length, 0) <= CONVERSATION_COPY_MAX_TOTAL);
	assert.equal(large.length, 10);
	assert.equal(large[0].messageIds[0], "l0");

	const [row] = next([], [keep("m1")]);
	assert.equal(isUsableConversation(row, "user_a", "b1", NOW), true);
	assert.equal(isUsableConversation(row, "user_b", "b1", NOW), false);
	assert.equal(isUsableConversation({ ...row, key: localCopyKey("user_b", "m1") }, "user_a", "b1", NOW), false);
	assert.equal(isUsableConversation(row, "user_a", "b2", NOW), false);
	assert.equal(isUsableConversation(null, "user_a", "b1", NOW), false);
	// Another user's, another build's and a week-old row are left out by the next write, whatever it is.
	assert.deepEqual(next([row], [], NOW, "user_b"), []);
	assert.deepEqual(next([row], [], NOW, "user_a", "b2"), []);
	assert.deepEqual(next([row], [], NOW + LOCAL_COPY_MAX_AGE_MS + 1), []);
	// A row nothing changed is the same object, so it is not written again; another user's change is left out.
	assert.equal(next([row], [keep("m2", NOW, {}, "user_b")])[0], row);
	assert.equal(next([row], [keep("m2", NOW, {}, "user_b")]).length, 1);
});

test("a change another tab was slow to write does not go over a newer answer", () => {
	const next = (rows, changes) => nextConversationRecords(rows, changes, "user_a", "b1", NOW + 10);
	const newer = next([], [keep("m1", NOW, { read: true })]);
	const patch = (at) => ({ type: "patch", messageIds: ["m1"], patch: { read: false }, user: "user_a", at });
	assert.equal(next(newer, [patch(NOW - 5)])[0], newer[0]);
	assert.equal(JSON.parse(next(newer, [patch(NOW + 5)])[0].body).messages[0].read, false);
	assert.equal(next(newer, [keep("m1", NOW - 5, { read: false })])[0], newer[0]);
	assert.equal(next(newer, [{ type: "forget", messageIds: ["m1"], user: "user_a", at: NOW - 5 }])[0], newer[0]);
	assert.deepEqual(next(newer, [{ type: "forget", messageIds: ["m1"], user: "user_a", at: NOW + 5 }]), []);
});

test("a mailbox the user may no longer open takes its conversations along", () => {
	const rows = nextConversationRecords([], [keep("m1"), keep("m2", NOW, { mailboxId: "mb_2" })], "user_a", "b1", NOW);
	assert.equal(rows.length, 2);
	const put = (body) => [{ type: "put", url: "/api/mailboxes", body, user: "user_a", at: NOW }];
	const left = nextConversationRecords(rows, put({ mailboxes: [{ id: "mb_1" }] }), "user_a", "b1", NOW);
	assert.deepEqual(
		left.map(({ mailboxId }) => mailboxId),
		["mb_1"],
	);
	assert.deepEqual(nextConversationRecords(rows, put({ mailboxes: [] }), "user_a", "b1", NOW), []);
});

test("an opened conversation is there at the next open; one only fetched ahead is not", async () => {
	await freshBrowser();
	await open("m1");
	assert.equal((await onDisk()).length, 1);
	assert.equal((await keptReaderThread("m1")).messages[0].textBody, "Body of m1");
	assert.equal(await keptReaderThread("m2"), null);

	server.body = answerOf([message("m3")]);
	warmNeighbourThread("m3");
	await new Promise((resolve) => setTimeout(resolve, 10));
	await localCopySettled();
	assert.equal((await onDisk()).length, 1);
	// Opened after all: the same request is kept.
	await fetchReaderThread("m3");
	await new Promise((resolve) => setImmediate(resolve));
	await localCopySettled();
	assert.equal((await onDisk()).length, 2);
});

test("with the setting off nothing opens IndexedDB, and turning it off removes everything", async () => {
	await freshBrowser({ on: false });
	await open("m1");
	patchKeptMessages(["m1"], { read: true });
	forgetConversations(null);
	await localCopySettled();
	assert.equal(keptReaderThread("m1"), null);
	assert.deepEqual(await indexedDB.databases(), []);

	setLocalCopy(true);
	await open("m1");
	const reading = readKeptConversation("m1");
	server.body = answerOf([message("m2")]);
	await fetchReaderThread("m2");
	setLocalCopy(false);
	// A read and a write that were on their way give nothing and write nothing.
	assert.equal(await reading, null);
	await localCopySettled();
	assert.equal(await onDisk(), null);
	assert.equal(keptReaderThread("m1"), null);
});

test("sign-out, an account switch and an ended session leave nothing, and nobody else is shown any of it", async () => {
	await freshBrowser();
	await open("m1");
	clearClientSessionKey(true);
	assert.equal(keptReaderThread("m1"), null);
	await wipeLocalCopy();
	assert.equal(await onDisk(), null);

	// Another user signs in over the first, with the setting on for them too, and the wipe never ran.
	await freshBrowser();
	await open("m1");
	stored.set(SESSION_KEY, "user_b");
	stored.set(LOCAL_COPY_SETTING_KEY, "user_b");
	// This tab still shows user A, so it reads for nobody; a new tab of user B finds nothing.
	assert.equal(keptReaderThread("m1"), null);
	settleTabAccount("user_b");
	assert.equal(await keptReaderThread("m1"), null);
	// Whatever B's tab writes next removes A's rows.
	server.user = "user_b";
	await open("b1");
	assert.deepEqual(
		(await onDisk()).map(({ user }) => user),
		["user_b"],
	);

	// The server knows no session any more.
	await freshBrowser();
	await open("m1");
	globalThis.fetch = ((send) => async (url) => {
		globalThis.fetch = send;
		return String(url) === "/api/auth/me" ? Response.json({ error: "Unauthorized" }, { status: 401 }) : send(url);
	})(globalThis.fetch);
	assert.equal(await fetchAuthMe(), null);
	await localCopySettled();
	assert.equal(await onDisk(), null);
});

test("a half-finished switch: an answer in flight for another user is not kept, and ends the copy", async () => {
	await freshBrowser();
	await open("m1");
	// Another tab changed the cookie and closed before it changed the session key.
	server.user = "user_b";
	server.body = answerOf([message("m2", { textBody: "User B's mail" })]);
	void fetchReaderThread("m2").catch(() => undefined);
	await new Promise((resolve) => setTimeout(resolve, 20));
	await localCopySettled();
	assert.equal(keptReaderThread("m1"), null);
	assert.equal(await onDisk(), null);
	assert.equal(stored.get(SESSION_KEY), "user_b");
});

test("an answer in flight while another tab finishes a switch is not kept as either user's", async () => {
	await freshBrowser();
	await open("m1");
	let answer = () => {};
	server.gate = new Promise((resolve) => (answer = resolve));
	server.body = answerOf([message("m2")]);
	const asked = fetchReaderThread("m2");
	stored.set(SESSION_KEY, "user_b");
	stored.set(LOCAL_COPY_SETTING_KEY, "user_b");
	answer();
	await Promise.race([asked, new Promise((resolve) => setTimeout(resolve, 20))]);
	await localCopySettled();
	assert.ok(!((await onDisk()) ?? []).some(({ messageIds }) => messageIds.includes("m2")));
});

test("an answer that names nobody, or that the server says not to store, is not kept", async () => {
	await freshBrowser();
	server.user = "";
	await open("m1");
	assert.equal(await onDisk(), null);
	await freshBrowser();
	// The framework's own default, on every answer without a policy: no mark of this one.
	server.headers = { "Cache-Control": "private, no-cache, no-store, max-age=0, must-revalidate" };
	await open("m1");
	assert.equal((await onDisk()).length, 1);
	server.headers = { "Cache-Control": "private, no-store" };
	await open("m1");
	assert.deepEqual(await onDisk(), []);
});

test("a message that is gone, or no longer the user's to read, goes from the copy, whichever message asked", async () => {
	for (const status of [404, 403]) {
		await freshBrowser();
		await open("m1", answerOf([message("m1"), message("m2")]));
		await open("m3");
		server.status = status;
		server.body = { error: "Not found" };
		assert.equal((await fetchReaderThread("m2")).refused, true);
		// At once in this tab, also before the write.
		assert.equal(await keptReaderThread("m1"), null);
		await localCopySettled();
		assert.deepEqual(
			(await onDisk()).map(({ messageIds }) => messageIds),
			[["m3"]],
		);
		await refetchConversation("m3");
		await localCopySettled();
		assert.deepEqual(await onDisk(), []);
	}
	// A server that fails says nothing about the message.
	await freshBrowser();
	await open("m1");
	server.status = 503;
	server.body = { error: "Try again" };
	assert.equal((await fetchReaderThread("m1")).refused, false);
	await localCopySettled();
	assert.equal((await onDisk()).length, 1);
});

test("a message that became unsettled is removed when the server says so", async () => {
	await freshBrowser();
	await open("m1");
	await open("m1", answerOf([message("m1"), message("m2", { status: "queued", direction: "outbound" })]));
	assert.deepEqual(await onDisk(), []);
});

test("read marks, stars and snoozes reach the copy, also over an answer from before them", async () => {
	await freshBrowser();
	await open("m1", answerOf([message("m1"), message("m2")]));
	setCachedMessageRead("m1", true);
	patchKeptMessages(["m2"], { starred: true });
	const states = async () => (await keptReaderThread("m1")).messages.map(({ read, starred }) => [read, starred]);
	const expected = [
		[true, false],
		[false, true],
	];
	assert.deepEqual(await states(), expected);
	await localCopySettled();
	assert.deepEqual(await states(), expected);

	// Asked before the click, answered after it.
	let answer = () => {};
	server.gate = new Promise((resolve) => (answer = resolve));
	server.body = answerOf([message("m4")]);
	const asked = fetchReaderThread("m4");
	setCachedMessageRead("m4", true);
	answer();
	await asked;
	await new Promise((resolve) => setImmediate(resolve));
	await localCopySettled();
	assert.equal((await keptReaderThread("m4")).messages[0].read, true);
});

test("an action removes its conversations, a change that names none removes all, and an older answer brings none back", async () => {
	await freshBrowser();
	await open("m1");
	await open("m2");
	announce({ realtime: true });
	announce({ readIds: ["m1"] });
	announce({ changedIds: [] });
	await localCopySettled();
	assert.equal((await onDisk()).length, 2);

	let answer = () => {};
	server.gate = new Promise((resolve) => (answer = resolve));
	server.body = answerOf([message("m1")]);
	const asked = fetchReaderThread("m1");
	announce({ changedIds: ["m1"] });
	answer();
	await asked;
	await new Promise((resolve) => setImmediate(resolve));
	await localCopySettled();
	assert.deepEqual(
		(await onDisk()).map(({ messageIds }) => messageIds),
		[["m2"]],
	);
	window.dispatchEvent(new Event("kite:messages-changed"));
	await localCopySettled();
	assert.deepEqual(await onDisk(), []);
});

test("no room, no IndexedDB and a read that fails are as if nothing was kept", async () => {
	await freshBrowser();
	await open("m1");
	const { IDBObjectStore } = await import("fake-indexeddb");
	const { put, get } = IDBObjectStore.prototype;
	IDBObjectStore.prototype.get = () => {
		throw new DOMException("broken", "InvalidStateError");
	};
	assert.equal(await keptReaderThread("m1"), null);
	IDBObjectStore.prototype.get = get;
	IDBObjectStore.prototype.put = () => {
		throw new DOMException("no room", "QuotaExceededError");
	};
	await open("m2");
	IDBObjectStore.prototype.put = put;
	assert.equal(await onDisk(), null);

	await freshBrowser();
	stored.set(LOCAL_COPY_KEPT_KEY, "1");
	indexedDB.open = () => {
		throw new DOMException("refused", "SecurityError");
	};
	await open("m1");
	stored.set(LOCAL_COPY_KEPT_KEY, "1");
	assert.equal(await keptReaderThread("m1"), null);
	stored.set(LOCAL_COPY_KEPT_KEY, LOCAL_COPY_WIPING);
	assert.equal(keptReaderThread("m1"), null);
});

test("a start reads no conversation, and a session answer alone leaves them unread", async () => {
	await freshBrowser();
	await open("m1");
	saveLocalAnswer("/api/auth/me", { user: { id: "user_a" } }, "user_a");
	await localCopySettled();
	assert.equal((await onDisk()).length, 1);
});
