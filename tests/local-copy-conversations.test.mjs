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
	forgottenFrom,
	forgottenText,
	goneFromLists,
	listsNotIn,
	isUsableConversation,
	nextConversationRecords,
	parsedConversation,
	LOCAL_COPY_CONVERSATIONS,
	LOCAL_COPY_DB,
	LOCAL_COPY_FORGOTTEN_KEY,
	LOCAL_COPY_KEPT_KEY,
	LOCAL_COPY_MAX_AGE_MS,
	LOCAL_COPY_SETTING_KEY,
	LOCAL_COPY_WIPING,
	localCopyKey,
	keptConversation,
} = await bundleModules("kite-conversation-copy-utils-", [
	[
		"CONVERSATION_COPY_MAX, CONVERSATION_COPY_MAX_LENGTH, CONVERSATION_COPY_MAX_TOTAL, forgottenFrom, forgottenText, goneFromLists, listsNotIn, isUsableConversation, nextConversationRecords, parsedConversation",
		"src/lib/local-copy/conversation-copy-utils.ts",
	],
	[
		"LOCAL_COPY_CONVERSATIONS, LOCAL_COPY_DB, LOCAL_COPY_FORGOTTEN_KEY, LOCAL_COPY_KEPT_KEY, LOCAL_COPY_MAX_AGE_MS, LOCAL_COPY_SETTING_KEY, LOCAL_COPY_WIPING, localCopyKey",
		"src/lib/local-copy/local-copy-utils.ts",
	],
	["keptConversation", "src/components/messages/reader-thread-copy-utils.ts"],
]);
const {
	confirmLocalCopyUser,
	dropLocalAnswers,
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
	rememberConversation,
	setCachedMessageRead,
	settleTabAccount,
	clearClientSessionKey,
	fetchAuthMe,
	fetchMessageList,
	isRefusedList,
	clearMessageListCache,
	fetchMailboxOptions,
	isFailedMailboxList,
	postBulkMessageBatch,
} = await bundleModules(
	"kite-conversation-copy-",
	[
		[
			"confirmLocalCopyUser, dropLocalAnswers, forgetConversations, localCopySettled, patchKeptMessages, readKeptConversation, saveLocalAnswer, setLocalCopy, wipeLocalCopy",
			"src/lib/local-copy/local-copy.ts",
		],
		[
			"fetchReaderThread, keptReaderThread, refetchConversation, warmNeighbourThread",
			"src/components/messages/reader-thread.ts",
		],
		["clearMessageDetailCache, rememberConversation, setCachedMessageRead", "src/lib/messages/detail-cache.ts"],
		["settleTabAccount", "src/lib/auth/tab-account.ts"],
		["clearClientSessionKey", "src/lib/auth/client.ts"],
		["fetchAuthMe", "src/lib/auth/me-client.ts"],
		["fetchMessageList, isRefusedList, clearMessageListCache", "src/hooks/utils.ts"],
		["fetchMailboxOptions, isFailedMailboxList", "src/components/mailbox-provider-utils.ts"],
		["postBulkMessageBatch", "src/components/messages/bulk-request.ts"],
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
	toAddr: "me@example.com",
	createdAt: "2026-12-20T10:00:00.000Z",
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
	assert.equal(keptConversation("m1", answerOf([message("m1", { htmlBodyMissing: "unavailable" })])), null);
	assert.equal(keptConversation("m1", answerOf([message("m1", { bccAddr: "hidden@example.com" })])), null);
	const spamSignals = JSON.stringify([{ id: "dmarc_failed", score: 5, reason: "DMARC failed" }]);
	assert.equal(keptConversation("m1", answerOf([message("m1", { spamSignals })])), null);
	assert.equal(keptConversation("m1", answerOf([message("m1")], { spoofedContact: true })), null);
	// Mail whose sender waits for a Screener decision, also where it is delivered to the Inbox (status "received").
	assert.equal(keptConversation("m1", answerOf([message("m1"), message("m2", { screenerPending: true })])), null);
	// A picture written into the HTML; one that is attached, linked, or only talked about is not in the text.
	for (const html of [
		'<img src="data:image/png;base64,iVBORw0KGgo=">',
		'<img src="data&#58;image/gif;base64,R0lGOD">',
		"<div style=\"background:url('DATA:image/svg+xml,%3Csvg%3E')\">",
		'<img src="data:;base64,iVBORw0KGgo=">',
		'<img src="da\nta:image/png;base64,iVBORw0KGgo=">',
		'<img src="data:im\tage/png;ba\tse64,iVBORw0KGgo=">',
		'<img src="d&#97;&Tab;t&#x61;&colon;im&NewLine;age/png,iVBORw0KGgo=">',
		'<img src="data:application/octet-stream,GIF89a">',
		'<div style="background:url(\\64 ata:image/png;base64,iVBORw0KGgo=)">',
		"<style>p{background:url('\\000064\\61\\t\\61\\3a image/gif,GIF89a')}</style>",
		'<div style="background:url(&bsol;64 ata:image/png,iVBORw0KGgo=)">',
	])
		assert.equal(keptConversation("m1", answerOf([message("m1", { htmlBody: html })])), null, html);
	for (const html of [
		'<img src="cid:logo">',
		'<img src="https://images.example/a.png">',
		"<p>Your data: name, address</p>",
		"<p>In C:\\data\\images</p>",
	])
		assert.ok(keptConversation("m1", answerOf([message("m1", { htmlBody: html })])), html);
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

/** The messages in the kept conversations. */
const ids = async () => ((await onDisk()) ?? []).flatMap(({ messageIds }) => messageIds).sort();
/** Without running any timer early, as `localCopySettled` does: what is on disk soon after. */
async function untilKept(expected, withinMs = 300) {
	const end = Date.now() + withinMs;
	while (Date.now() < end && String(await ids()) !== String(expected)) await new Promise((r) => setTimeout(r, 10));
	assert.deepEqual(await ids(), expected);
}

test("a removal is made at once, not with the lists, and one a closing tab cut short is made by the next page", async () => {
	await freshBrowser();
	await open("m1");
	await open("m2");
	// Well within the wait of a list's drop, and without anything flushing the timer.
	announce({ changedIds: ["m1"] });
	await untilKept(["m2"]);
	// Also when the server refuses it.
	server.status = 404;
	server.body = { error: "Not found" };
	await fetchReaderThread("m2");
	await untilKept([]);

	// Deleted or reported: noted before the request has left, so a tab closed before its answer leaves nothing.
	await freshBrowser();
	await open("m1");
	await open("m2");
	void postBulkMessageBatch({ messageIds: ["m2"], action: "read" });
	assert.equal(stored.has(LOCAL_COPY_FORGOTTEN_KEY), false);
	void postBulkMessageBatch({ messageIds: ["m1"], action: "trash" });
	assert.deepEqual(
		forgottenFrom(stored.get(LOCAL_COPY_FORGOTTEN_KEY), "user_a").map(({ messageIds }) => messageIds),
		[["m1"]],
	);
	announce({ changedIds: ["m1"] });
	assert.equal(forgottenFrom(stored.get(LOCAL_COPY_FORGOTTEN_KEY), "user_a").length, 1);
	await untilKept(["m2"]);

	// The tab died with the note written and the database untouched.
	await freshBrowser();
	await open("m1");
	await open("m2");
	const note = forgottenText([{ type: "forget", user: "user_a", at: Date.now(), messageIds: ["m1"] }]);
	stored.set(LOCAL_COPY_FORGOTTEN_KEY, note);
	assert.equal(await keptReaderThread("m1"), null);
	assert.deepEqual(await ids(), ["m1", "m2"]);
	await bundleModules("kite-local-copy-next-page-", [["localCopySettled", "src/lib/local-copy/local-copy.ts"]]);
	await untilKept(["m2"], 2_000);
	// The note stays for a minute, for an answer another tab was slow to write; then the next write clears it.
	assert.equal(stored.has(LOCAL_COPY_FORGOTTEN_KEY), true);
	stored.set(
		LOCAL_COPY_FORGOTTEN_KEY,
		forgottenText([{ type: "forget", user: "user_a", at: Date.now() - 61_000, messageIds: ["m1"] }]),
	);
	await open("m3");
	assert.equal(stored.has(LOCAL_COPY_FORGOTTEN_KEY), false);
	stored.set(LOCAL_COPY_FORGOTTEN_KEY, note);
	await wipeLocalCopy();
	assert.equal(stored.has(LOCAL_COPY_FORGOTTEN_KEY), false);
});

test("a removal is made at once also when the browser has no room to note it", async (t) => {
	await freshBrowser();
	await open("m1");
	await open("m2");
	const { setItem } = localStorage;
	t.after(() => (localStorage.setItem = setItem));
	localStorage.setItem = (key, value) => {
		if (key === LOCAL_COPY_FORGOTTEN_KEY) throw new Error("QuotaExceededError");
		setItem.call(localStorage, key, value);
	};
	announce({ changedIds: ["m1"] });
	await untilKept(["m2"]);
	assert.equal(stored.has(LOCAL_COPY_FORGOTTEN_KEY), false);

	// The answer of a message opened just before still waits to be written: it does not bring the text back.
	server.body = answerOf([message("m3")]);
	await fetchReaderThread("m3");
	await new Promise((resolve) => setImmediate(resolve));
	announce({ changedIds: ["m3"] });
	await localCopySettled();
	assert.deepEqual(await ids(), ["m2"]);
});

test("removals are noted for one user, and too many of them become one that names none", () => {
	const entry = (at, messageIds, user = "user_a") => ({ type: "forget", user, at, messageIds });
	assert.deepEqual(forgottenFrom(forgottenText([entry(1, ["m1"]), entry(2, null)]), "user_a"), [
		entry(1, ["m1"]),
		entry(2, null),
	]);
	assert.deepEqual(forgottenFrom(forgottenText([entry(1, ["m1"])]), "user_b"), []);
	for (const text of [null, "{", "7", "[null]"]) assert.deepEqual(forgottenFrom(text, "user_a"), []);
	assert.equal(forgottenText([]), null);
	const many = Array.from({ length: 5_000 }, (_, i) => `message-${i}`);
	assert.deepEqual(forgottenFrom(forgottenText([entry(9, many), entry(3, ["m1"])]), "user_a"), [entry(9, null)]);
});

test("a refreshed conversation without one of its messages, or with one put aside, takes the kept one along", async () => {
	const pair = answerOf([message("m1"), message("m2")]);
	for (const left of [
		[message("m1")],
		[message("m1"), message("m2", { status: "spam" })],
		[message("m1"), message("m2", { screenerPending: true })],
	]) {
		await freshBrowser();
		await open("m1", pair);
		rememberConversation("m1", pair.messages, stored.get(SESSION_KEY));
		await refetchConversation("m1");
		await localCopySettled();
		assert.deepEqual(await ids(), ["m1", "m2"], "nothing changed");
		server.body = { threadId: "t1", messages: left };
		await refetchConversation("m1");
		await untilKept([]);
	}
	// Opened by another message of it: the copy kept under the first goes, kept anew or not.
	await freshBrowser();
	await open("m1", pair);
	await open("m3", answerOf([message("m1"), message("m3")]));
	assert.deepEqual(await ids(), ["m1", "m3"]);
	await open("m1", answerOf([message("m1"), message("m3")]));
	await open("m4", answerOf([message("m1"), message("m4", { bccAddr: "hidden@example.com" })]));
	assert.deepEqual(await ids(), []);
});

const LIST = "status=received&direction=inbound&mailboxId=mb_1&limit=50";
const row = (id, day, extra = {}) => ({
	id,
	status: "received",
	createdAt: `2026-12-${day}T10:00:00.000Z`,
	threadMessageIds: [id],
	...extra,
});

test("what a list no longer has goes, unless it was only pushed off a full page or merely left a passing view", () => {
	const gone = (before, after, query = LIST) => {
		const url = `/api/messages?${query}`;
		const record = { key: localCopyKey("user_a", url), user: "user_a", url, build: "b1", at: NOW, body: before };
		const put = { type: "put", url, body: after, user: "user_a", at: NOW + 5 };
		return goneFromLists(
			[record, null],
			[put, { type: "drop", kinds: ["list"], user: "user_a", at: NOW }],
			"user_a",
			"b1",
			NOW + 5,
		);
	};
	const before = { messages: [row("m3", 13), row("m2", 12, { threadMessageIds: ["m2", "m0"] }), row("m1", 11)] };
	assert.deepEqual(gone(before, { messages: [row("m3", 13)] }), [
		{ type: "forget", messageIds: ["m2", "m0", "m1"], user: "user_a", at: NOW + 5 },
	]);
	// One message of a conversation that is still listed.
	assert.deepEqual(gone(before, { messages: [row("m3", 13), row("m2", 12), row("m1", 11)] })[0].messageIds, ["m0"]);
	// A full page: only what would still be on it.
	const page = { messages: [row("m4", 14), row("m2", 12, { threadMessageIds: ["m2", "m0"] })], nextCursor: "c" };
	assert.deepEqual(gone(before, page)[0].messageIds, ["m3"]);
	assert.deepEqual(gone(before, before), []);
	assert.deepEqual(gone(null, before), []);
	for (const passing of ["read=unread", "starred=true", "snoozed=true"])
		assert.deepEqual(gone(before, { messages: [] }, `${passing}&limit=50`), []);
	assert.deepEqual(gone(before, null)[0].messageIds.length, 4);
});

test("a list this tab gets anyway removes what it shows was moved or deleted elsewhere", async () => {
	const list = async (query, messages) => {
		server.body = { messages, nextCursor: null };
		clearMessageListCache();
		await fetchMessageList(new URLSearchParams(query));
		await localCopySettled();
	};
	await freshBrowser();
	for (const id of ["m1", "m2", "m3", "m4", "m5"]) await open(id);
	await list(LIST, [row("m1", 11), row("m2", 12)]);
	assert.equal((await ids()).length, 5);
	// Deleted on a phone while Kite was not open here: the next start's own list says so.
	await list(LIST, [row("m1", 11)]);
	assert.deepEqual(await ids(), ["m1", "m3", "m4", "m5"]);
	await list("status=trash&limit=50", [row("m3", 13, { status: "trash" })]);
	assert.equal(stored.has(LOCAL_COPY_FORGOTTEN_KEY), false, "a Trash list is no removal made here");
	await list("q=plan&limit=50", [row("m4", 13, { status: "spam" })]);
	await list("starred=true&limit=50", [row("m5", 13, { screenerPending: true })]);
	assert.deepEqual(await ids(), ["m1"]);
});

test("a mailbox that is gone takes only its own conversations along, and a refused list none", async () => {
	await freshBrowser();
	await open("m1");
	await open("m2", answerOf([message("m2", { mailboxId: "mb_2" })]));
	const both = "status=received&direction=inbound&mailboxIds=mb_1%2Cmb_2&limit=50";
	const ask = async (query, status, body) => {
		server = { ...server, status, body };
		clearMessageListCache();
		const answer = await fetchMessageList(new URLSearchParams(query));
		await localCopySettled();
		return answer;
	};
	const rows = [row("m1", 11, { mailboxId: "mb_1" }), row("m2", 12, { mailboxId: "mb_2" })];
	await ask(LIST, 200, { messages: [rows[0]], nextCursor: null });
	await ask(both, 200, { messages: rows, nextCursor: null });

	// Asked with a mailbox that is gone, the server refuses the whole list: that says nothing about any message in it.
	for (const query of [LIST, both]) {
		assert.equal(isRefusedList(await ask(query, 404, { error: "Mailbox not found" })), true);
		assert.deepEqual(await ids(), ["m1", "m2"]);
	}
	// A mailbox list that failed says nothing either; the new one says which mailboxes are left.
	const askMailboxes = async (status, body) => {
		server = { ...server, status, body };
		const mailboxes = await fetchMailboxOptions(true);
		await localCopySettled();
		return mailboxes;
	};
	assert.equal(isFailedMailboxList(await askMailboxes(503, { error: "Try again" })), true);
	assert.deepEqual(await ids(), ["m1", "m2"]);
	await askMailboxes(200, { mailboxes: [{ id: "mb_2" }] });
	assert.deepEqual(await ids(), ["m2"]);
	assert.equal(await keptReaderThread("m1"), null);
	assert.ok(await keptReaderThread("m2"));
});

test("a list dropped before the server's slow answer arrives is still what that answer is compared with", async () => {
	await freshBrowser();
	await open("m1");
	await open("m2");
	const url = `/api/messages?${LIST}`;
	saveLocalAnswer(url, { messages: [row("m1", 11), row("m2", 12)], nextCursor: null }, "user_a");
	await localCopySettled();
	// The realtime socket opened: the lists are dropped three seconds later, with no answer yet.
	dropLocalAnswers(["list"]);
	await localCopySettled();
	assert.deepEqual(await ids(), ["m1", "m2"]);
	saveLocalAnswer(url, { messages: [row("m1", 11)], nextCursor: null }, "user_a");
	await localCopySettled();
	assert.deepEqual(await ids(), ["m1"]);

	const url2 = `/api/messages?${LIST}&offset=0`;
	const record = (address, at) => ({
		key: localCopyKey("user_a", address),
		user: "user_a",
		url: address,
		build: "b1",
		at,
		body: {},
	});
	const [older, newer, other] = [record(url, NOW - 2), record(url, NOW - 1), record("/api/mailboxes", NOW)];
	const left = (before, after) => listsNotIn(before, after, "user_a", "b1", NOW);
	assert.deepEqual(left([older, newer, other, null], []), [newer]);
	assert.deepEqual(left([older, newer], [record(url, NOW)]), []);
	assert.deepEqual(left([older], [record(url2, NOW)]), [older]);
	assert.deepEqual(listsNotIn([older], [], "user_b", "b1", NOW), []);
});

test("a damaged row is not shown, and goes with the next change to it", async () => {
	const good = { threadId: null, messages: [message("m1")], opened: {} };
	assert.ok(parsedConversation(JSON.stringify(good)));
	assert.ok(parsedConversation(JSON.stringify({ ...good, opened: { message: message("m1") } })));
	const damaged = [
		"{",
		"null",
		"{}",
		JSON.stringify({ ...good, opened: null }),
		JSON.stringify({ ...good, opened: { message: 1 } }),
		JSON.stringify({ ...good, messages: [null] }),
		JSON.stringify({ ...good, messages: [message("m1", { htmlBody: {} })] }),
		JSON.stringify({ ...good, messages: [message("m1", { fromAddr: undefined })] }),
		JSON.stringify({ ...good, messages: [message("m1", { attachments: [null] })] }),
	];
	for (const body of damaged) assert.equal(parsedConversation(body), null, body);

	await freshBrowser();
	await open("m1");
	const [kept] = await onDisk();
	await new Promise((resolve) => {
		const request = indexedDB.open(LOCAL_COPY_DB);
		request.onsuccess = () => {
			const write = request.result.transaction(LOCAL_COPY_CONVERSATIONS, "readwrite");
			write.objectStore(LOCAL_COPY_CONVERSATIONS).put({ ...kept, body: damaged[6] });
			write.oncomplete = () => resolve(request.result.close());
		};
	});
	assert.equal(await keptReaderThread("m1"), null);
	patchKeptMessages(["m1"], { read: true });
	await localCopySettled();
	assert.deepEqual(await onDisk(), []);
});
