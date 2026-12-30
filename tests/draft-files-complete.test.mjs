import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { draftFixture, lib } from "./support/jmap-draft.mjs";
import { bundleModules, root } from "./support/modules-bundle.mjs";
import { OTHER_APP_DRAFTS, otherAppBody } from "./support/other-app-drafts.mjs";

/**
 * A mail never leaves without one of its files, and a refused draft leaves nothing behind: the real JMAP processor, the
 * real routes and the real send code on a migrated database, with a bucket that fails or loses an object on order. Only
 * the request's cookies and the provider's HTTP call are stand-ins.
 */
const directory = makeBundleDirectory("kite-draft-files-");
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { processOutboundQueue, sendEmail } from "./src/lib/email/send.ts";
			export { cancelQueuedSend, sendQueuedNow } from "./src/lib/email/queued-send.ts";
			export { confirmAgentSend, getAgentSendRequest, requestAgentSend } from "./src/lib/agent/approvals/utils.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export { POST as sendRoute } from "./src/app/api/send/route.ts";
			export { POST as draftsRoute } from "./src/app/api/drafts/route.ts";
			export { GET as draftGet, PATCH as draftRoute } from "./src/app/api/drafts/[id]/route.ts";
			export { DELETE as draftFileRoute } from "./src/app/api/drafts/[id]/attachments/[attachmentId]/route.ts";
			export { processInboundMessage } from "./src/lib/email/inbound.ts";
			export { deleteMessageAttachment } from "./src/lib/email/attachments.ts";
			export { sealSetting } from "./src/lib/security/secret-box.ts";
			export { foundOrGone } from "./src/lib/storage/out-of-reach.ts";
			export { withStorage } from "./src/lib/storage/router.ts";
			export { clearStorageConfigCache } from "./src/lib/storage/config.ts";
			export { derivedTextBody } from "./src/lib/email/bodies-utils.ts";
		`,
		resolveDir: root,
		sourcefile: "draft-files-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	absWorkingDir: root,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: {
		"next/server": "next/server.js",
		"cloudflare:workers": "./server/runtime/cloudflare-workers.ts",
	},
	plugins: [
		{
			name: "cookies",
			setup(builder) {
				builder.onResolve({ filter: /^next\/headers$/ }, () => ({ path: "headers", namespace: "cookies" }));
				builder.onLoad({ filter: /.*/, namespace: "cookies" }, () => ({
					contents: `
						export const cookies = async () => ({ get: (name) => globalThis.__testCookies?.[name] });
						export const headers = async () => new Headers();`,
				}));
			},
		},
	],
	logLevel: "silent",
});
const app = await import(pathToFileURL(join(directory, "entry.mjs")).href);
// The composer's own rules, run in a DOM as the browser runs them.
const composer = await bundleModules(
	"kite-composer-draft-",
	[
		["composerPictures, displayedPictureHtml, editorPictureHtml", "src/components/compose/composer-picture-utils.ts"],
		["splitStoredDraftHtml, joinQuotedHtml", "src/components/compose/rich-text-utils.ts"],
	],
	{ sourcemap: false },
);
const { window } = new JSDOM("<!doctype html><body></body>", { url: "https://kite.test/drafts" });

/** Runs a part of the composer as the browser would. */
function inBrowser(run) {
	Object.assign(globalThis, { window, document: window.document });
	try {
		return run();
	} finally {
		delete globalThis.window;
		delete globalThis.document;
	}
}

/** A stored draft as the composer opens it, without the pictures put on screen; main's, but for `kept` addresses. */
const onMain = (html) =>
	inBrowser(() => {
		const { body, quoted } = composer.splitStoredDraftHtml(html, null);
		return composer.joinQuotedHtml(body, quoted);
	});

const ORIGIN = "https://kite.test";
const OWNER = { id: "owner", email: "owner@example.com", role: "admin" };
const BODY = { bodyValues: { t: { value: "Two files" } }, textBody: [{ partId: "t", type: "text/plain" }] };
const LOST = /"b\.txt" can no longer be read/;
const bytes = (text) => new TextEncoder().encode(text).buffer;

/** `draft()` stores a draft with a.txt and b.txt and gives each file's object; `sent` is what reached the provider. */
async function fixture(t) {
	const base = await draftFixture(t);
	const { env, bucket, database, upload, create, calls } = base;
	const sent = [];
	const queued = [];
	env.APP_URL = ORIGIN;
	env.OUTBOUND_QUEUE = { send: async (message) => void queued.push(message) };
	const store = new Map();
	t.mock.method(globalThis, "fetch", async (url, init) => {
		if (new URL(url).host === STORE_HOST) return answerFromStore(store, new URL(url).pathname, init);
		assert.equal(String(url), "https://api.resend.com/emails");
		sent.push(JSON.parse(init.body));
		return Response.json({ id: `resend-${sent.length}` });
	});
	globalThis.__kiteNodeEnv = env;
	globalThis.__testCookies = { ep_session: { value: await app.createSession(env, "owner") } };
	t.after(() => {
		delete globalThis.__kiteNodeEnv;
		delete globalThis.__testCookies;
	});
	const all = (sql, ...params) => database.db.prepare(sql).all(...params);
	const files = (id) =>
		Object.fromEntries(
			all("SELECT filename, id, r2_key AS key FROM message_attachments WHERE message_id = ?", id).map((row) => [
				row.filename,
				row,
			]),
		);
	const uploads = async () => ({
		attachments: [
			{ blobId: await upload("first", "text/plain", "a.txt"), type: "text/plain", name: "a.txt" },
			{ blobId: await upload("second", "text/plain", "b.txt"), type: "text/plain", name: "b.txt" },
		],
	});
	const draft = async () => {
		const result = await create({ ...BODY, ...(await uploads()) });
		assert.deepEqual(result.notCreated, {});
		const { id } = result.created.d;
		return { id, files: files(id) };
	};
	const post = async (route, path, body) => {
		const response = await route(
			new Request(`${ORIGIN}${path}`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Origin: ORIGIN },
				body: JSON.stringify(body),
			}),
		);
		return { status: response.status, body: await response.json() };
	};
	const submit = async (emailId) => {
		const args = { accountId: "owner", create: { s: { emailId, identityId: "mbx~owner@example.com" } } };
		const [[method, result]] = await calls([["EmailSubmission/set", args, "s"]]);
		assert.equal(method, "EmailSubmission/set", JSON.stringify(result));
		return result;
	};
	const status = (id) => all("SELECT status FROM messages WHERE id = ?", id)[0]?.status;
	const state = async () => ({
		messages: base.count("messages"),
		files: base.count("message_attachments"),
		objects: await base.objectKeys(),
	});
	return { ...base, bucket, sent, queued, all, files, uploads, draft, post, submit, status, state, store };
}

const STORE_HOST = "files.example.net";

/** An S3 store as far as a whole object goes: put, read, look and delete. */
function answerFromStore(store, path, { method = "GET", body }) {
	if (method === "PUT") store.set(path, new Uint8Array(body));
	if (method === "DELETE") store.delete(path);
	const found = store.get(path);
	if (!found && method !== "DELETE") return new Response(method === "HEAD" ? null : NO_SUCH_KEY, { status: 404 });
	return new Response(method === "GET" ? found : null, {
		headers: { etag: '"1"', "content-length": String(found?.byteLength ?? 0) },
	});
}
const NO_SUCH_KEY = "<Error><Code>NoSuchKey</Code><Message>No such key</Message></Error>";

/**
 * The same server with its mail in an S3 store: the real storage router, whose config finds the store's name with
 * `RESOLVE_HOST`. `during(problem, run)` runs with the name not resolving, or the saved config unreadable.
 */
async function storeFixture(t) {
	const base = await fixture(t);
	const { env: raw, database, ctx, queued } = base;
	let resolves = true;
	raw.APP_ENCRYPTION_KEY = "invented-key-for-draft-files-tests";
	raw.RESOLVE_HOST = async () => {
		if (!resolves) throw new Error("getaddrinfo EAI_AGAIN");
		return ["93.184.216.34"];
	};
	const credentials = await app.sealSetting(raw, JSON.stringify({ accessKeyId: "id", secretAccessKey: "invented" }));
	database.db
		.prepare(
			`INSERT INTO storage_stores (id, name, provider, endpoint, region, bucket, addressing, credentials, created_at, updated_at)
			 VALUES ('sto_mail', 'Mail', 'minio', '${STORE_HOST}', 'us-east-1', 'mail', 'path', ?, 1, 1)`,
		)
		.run(credentials);
	database.db.exec("INSERT INTO storage_routes (object_class, store_id, updated_at) VALUES ('mail', 'sto_mail', 1)");
	app.clearStorageConfigCache();
	const env = app.withStorage(raw);
	globalThis.__kiteNodeEnv = env;
	ctx.env = env;
	const during = async (problem, run) => {
		const prepare = raw.DB.prepare.bind(raw.DB);
		const unread = t.mock.method(raw.DB, "prepare", (sql) => {
			if (problem === "config" && /from storage_stores/i.test(sql)) throw new Error("D1_ERROR: secret detail");
			return prepare(sql);
		});
		resolves = problem !== "name";
		app.clearStorageConfigCache();
		try {
			return await run();
		} finally {
			unread.mock.restore();
			resolves = true;
			app.clearStorageConfigCache();
		}
	};
	/** A mail with one file that waits for its time, and what the queue does once that has come. */
	const scheduled = async () => {
		queued.length = 0;
		const { messageId } = await app.sendEmail(env, {
			userId: "owner",
			mailboxId: "mbx",
			from: "owner@example.com",
			to: "to@example.net",
			subject: "Later",
			text: "Hi",
			scheduledAt: new Date(Date.now() + 60_000),
			attachments: [{ filename: "b.txt", type: "text/plain", content: bytes("second"), disposition: "attachment" }],
		});
		const message = queued.find(({ kind }) => kind === "email.scheduled");
		const due = { ...message, scheduledAt: new Date(Date.now() - 1000).toISOString() };
		const job = () => base.all("SELECT status FROM outbound_jobs WHERE message_id = ?", messageId)[0].status;
		return { messageId, job, deliver: () => app.processOutboundQueue(env, due) };
	};
	return { ...base, env, during, scheduled };
}

const forwardOf = (id) => ({
	mailboxId: "mbx",
	from: "owner@example.com",
	subject: "Fwd: Draft",
	text: "See below",
	forwardOfMessageId: id,
});
const WEB = { from: "owner@example.com", to: "to@example.net", subject: "Two files", text: "Hi", mailboxId: "mbx" };
const OUT_OF_REACH = /The file storage cannot be reached right now/;

/** Makes the bucket's `nth` write of a file fail (uploads and raw messages do not count). */
function failNthFile(t, bucket, nth) {
	const put = bucket.put.bind(bucket);
	let count = 0;
	return t.mock.method(bucket, "put", async (key, ...rest) => {
		if (key.startsWith("attachments/") && ++count === nth) throw new Error("storage is down: secret detail");
		return put(key, ...rest);
	});
}

/** Makes every delete fail, of rows (alone or in a batch) and of objects, as a clean-up meets it when all is down. */
function failCleanUp(t, env) {
	const prepare = env.DB.prepare.bind(env.DB);
	const fail = async () => {
		throw new Error("D1_ERROR: secret detail");
	};
	const failing = { bind: () => failing, run: fail, all: fail, raw: fail, first: fail };
	const mocks = [
		t.mock.method(env.DB, "prepare", (sql) => (/^\s*delete /i.test(sql) ? failing : prepare(sql))),
		t.mock.method(env.BUCKET, "delete", fail),
	];
	return () => mocks.forEach(({ mock }) => mock.restore());
}

test("while a draft's files are being stored nobody finds the draft, and a send of it is refused", async (t) => {
	const { create, uploads, bucket, all, count, submit, sent, files } = await fixture(t);
	const put = bucket.put.bind(bucket);
	const seen = [];
	const named = await uploads();
	t.mock.method(bucket, "put", async (key, ...rest) => {
		if (key.startsWith("attachments/")) {
			// Another request, between two files: it lists the drafts and sends what it finds.
			seen.push(count("messages"));
			for (const { id } of all("SELECT id FROM messages")) await submit(id);
			const guessed = await submit(key.split("/")[1]);
			assert.deepEqual(guessed.notCreated.s?.properties, ["emailId"]);
		}
		return put(key, ...rest);
	});
	const { created } = await create({ ...BODY, ...named });
	assert.deepEqual(seen, [0, 0]);
	assert.equal(sent.length, 0);
	assert.deepEqual(Object.keys(files(created.d.id)), ["a.txt", "b.txt"]);
});

test("a file that fails half way refuses the draft and leaves nothing, also when the clean-up fails", async (t) => {
	const { create, uploads, bucket, env, state, count } = await fixture(t);
	const named = await uploads();
	const before = await state();
	const put = failNthFile(t, bucket, 2);
	const refused = { type: "serverFail", description: "The draft could not be saved" };
	assert.deepEqual((await create({ ...BODY, ...named })).notCreated.d, refused);
	assert.deepEqual(await state(), before);

	put.mock.restore();
	failNthFile(t, bucket, 2);
	const restore = failCleanUp(t, env);
	assert.deepEqual((await create({ ...BODY, ...named })).notCreated.d, refused);
	restore();
	// An object may stay behind then, but no draft that could be opened or sent.
	assert.equal(count("messages"), 0);
	assert.equal(count("message_attachments"), 0);
});

test("a database that refuses one of the files' rows refuses the draft whole", async (t) => {
	const { create, uploads, database, state } = await fixture(t);
	const named = await uploads();
	const before = await state();
	database.db.exec(`CREATE TRIGGER refuse_b BEFORE INSERT ON message_attachments WHEN NEW.filename = 'b.txt'
		BEGIN SELECT RAISE(ABORT, 'secret detail'); END`);
	const { d } = (await create({ ...BODY, ...named })).notCreated;
	assert.deepEqual(d, { type: "serverFail", description: "The draft could not be saved" });
	assert.deepEqual(await state(), before);
});

test("two drafts share an object: refusing the second leaves the first one's file", async (t) => {
	const { create, uploads, draft, bucket, state, files, submit, sent } = await fixture(t);
	const first = await draft();
	const named = await uploads();
	const shared = { blobId: `att~${first.files["a.txt"].id}` };
	const before = await state();
	const put = failNthFile(t, bucket, 1);
	assert.equal(
		(await create({ ...BODY, attachments: [shared, named.attachments[1]] })).notCreated.d.type,
		"serverFail",
	);
	put.mock.restore();
	assert.deepEqual(await state(), before);

	const { created } = await create({ ...BODY, attachments: [shared, named.attachments[1]] });
	assert.equal(files(created.d.id)["a.txt"].key, first.files["a.txt"].key, "the object is shared, not copied");
	assert.deepEqual((await submit(first.id)).notCreated, {});
	assert.deepEqual((await submit(created.d.id)).notCreated, {});
	for (const mail of sent)
		assert.deepEqual(
			mail.attachments.map(({ filename, content }) => [filename, atob(content)]),
			[
				["a.txt", "first"],
				["b.txt", "second"],
			],
		);
});

test("an object whose last row goes just before the draft is stored is written again, not pointed at", async (t) => {
	const { create, draft, env, database, bucket, files } = await fixture(t);
	const first = await draft();
	const { id, key } = first.files["a.txt"];
	const batch = env.DB.batch.bind(env.DB);
	let removed = false;
	t.mock.method(env.DB, "batch", async (statements) => {
		if (!removed) {
			removed = true;
			// The other message is deleted: its row goes, the object is about to.
			database.db.prepare("DELETE FROM message_attachments WHERE id = ?").run(id);
		}
		return batch(statements);
	});
	const { created } = await create({ ...BODY, attachments: [{ blobId: `att~${id}` }] });
	const copy = files(created.d.id)["a.txt"];
	assert.notEqual(copy.key, key);
	assert.equal(await (await bucket.get(copy.key)).text(), "first");
});

test("a copy never points at a lost object: a draft over JMAP is refused, a forward says which file it lacks", async (t) => {
	const { create, draft, bucket, state, post, files } = await fixture(t);
	const original = await draft();
	await bucket.delete(original.files["b.txt"].key);
	const before = await state();
	const named = ["a.txt", "b.txt"].map((name) => ({ blobId: `att~${original.files[name].id}` }));
	assert.deepEqual((await create({ ...BODY, attachments: named })).notCreated.d, {
		type: "blobNotFound",
		notFound: [named[1].blobId],
	});
	assert.deepEqual(await state(), before);

	const forward = await post(app.draftsRoute, "/api/drafts", forwardOf(original.id));
	assert.equal(forward.status, 200, JSON.stringify(forward.body));
	assert.deepEqual(forward.body.draft.missingAttachments, ["b.txt"]);
	assert.deepEqual(Object.keys(files(forward.body.draft.id)), ["a.txt"]);
});

test("a web forward arrives with its files or not at all: nothing stays that could be sent without them", async (t) => {
	const { draft, bucket, database, state, post, files, all } = await fixture(t);
	const original = await draft();
	const before = await state();
	const forward = () => post(app.draftsRoute, "/api/drafts", forwardOf(original.id));

	const head = t.mock.method(bucket, "head", async () => {
		throw new Error("storage is down");
	});
	const refused = await forward();
	assert.equal(refused.status, 503, JSON.stringify(refused.body));
	assert.match(refused.body.error, /cannot be reached right now/);
	assert.deepEqual(await state(), before);
	head.mock.restore();

	database.db.exec(`CREATE TRIGGER refuse_b BEFORE INSERT ON message_attachments WHEN NEW.filename = 'b.txt'
		BEGIN SELECT RAISE(ABORT, 'secret detail'); END`);
	await assert.rejects(forward());
	assert.deepEqual(await state(), before);
	database.db.exec("DROP TRIGGER refuse_b");

	const { status, body } = await forward();
	assert.equal(status, 200, JSON.stringify(body));
	assert.equal(body.draft.missingAttachments, undefined);
	assert.deepEqual(Object.keys(files(body.draft.id)), ["a.txt", "b.txt"]);
	assert.deepEqual(
		all("SELECT status, subject, to_addr FROM messages WHERE id = ?", body.draft.id).map((row) => ({ ...row })),
		[{ status: "draft", subject: "Fwd: Draft", to_addr: "" }],
	);

	// A message without files is forwarded as before.
	database.db.prepare("DELETE FROM message_attachments WHERE message_id = ?").run(original.id);
	const plain = await forward();
	assert.deepEqual([plain.status, plain.body.draft.attachments], [200, []]);
});

for (const [problem, what] of [
	["name", "a store whose name does not resolve"],
	["config", "a storage config that cannot be read"],
])
	test(`${what} loses no file: a waiting mail waits, a send and a forward say so and work later`, async (t) => {
		const { during, scheduled, draft, post, state, submit, create, files, sent, status, store } = await storeFixture(t);
		const waiting = await scheduled();
		const original = await draft();
		assert.equal(store.size, 3, "the files are in the S3 store");
		const forward = () => post(app.draftsRoute, "/api/drafts", forwardOf(original.id));
		const send = () => post(app.sendRoute, "/api/send", { ...WEB, draftId: original.id });
		const copy = () => create({ ...BODY, attachments: [{ blobId: `att~${original.files["b.txt"].id}` }] });
		const before = await state();

		await during(problem, async () => {
			await assert.rejects(waiting.deliver(), OUT_OF_REACH);
			assert.equal(waiting.job(), "queued");
			for (const answer of [await forward(), await send()]) {
				assert.equal(answer.status, 503);
				assert.match(answer.body.error, OUT_OF_REACH);
			}
			assert.equal((await copy()).notCreated.d.type, "serverFail");
			assert.notEqual((await submit(original.id)).notCreated.s, undefined);
			assert.deepEqual(await state(), before);
			assert.equal(sent.length, 0);
		});

		await waiting.deliver();
		assert.equal(status(waiting.messageId), "sent");
		assert.equal(sent[0].attachments.length, 1);
		const forwarded = (await forward()).body.draft;
		assert.equal(forwarded.missingAttachments, undefined);
		assert.deepEqual(Object.keys(files(forwarded.id)), ["a.txt", "b.txt"]);
		assert.deepEqual((await copy()).notCreated, {});
		assert.equal((await send()).status, 200);
		assert.equal(sent[1].attachments.length, 2);
	});

test("a file found elsewhere goes out while the store is out of reach", async (t) => {
	const { during, scheduled, bucket, store, files, sent } = await storeFixture(t);
	const waiting = await scheduled();
	const { key } = files(waiting.messageId)["b.txt"];
	await bucket.put(key, "second");
	store.clear();
	await during("name", waiting.deliver);
	assert.equal(atob(sent[0].attachments[0].content), "second");
});

test("a store the admin removed keeps no mail waiting: its files are lost, by name", async (t) => {
	const { scheduled, database, status, sent } = await storeFixture(t);
	const waiting = await scheduled();
	database.db.exec("DELETE FROM storage_routes; DELETE FROM storage_stores");
	app.clearStorageConfigCache();
	await assert.rejects(waiting.deliver(), LOST);
	assert.deepEqual([status(waiting.messageId), waiting.job(), sent.length], ["failed", "failed", 0]);
});

test("a file recorded in a cold store that is out of reach is not lost either", async (t) => {
	const { during, scheduled, database, store, files, sent } = await storeFixture(t);
	const waiting = await scheduled();
	const { key } = files(waiting.messageId)["b.txt"];
	// The mail class is back on the default store; only the cold location still names the S3 store.
	database.db.exec("DELETE FROM storage_routes");
	database.db
		.prepare(
			"INSERT INTO object_locations (key, object_class, store_id, size, moved_at) VALUES (?, 'mail', 'sto_mail', 6, 1)",
		)
		.run(key);
	assert.equal(store.size, 1);
	await during("name", async () => {
		await assert.rejects(waiting.deliver(), OUT_OF_REACH);
		assert.equal(waiting.job(), "queued");
	});
	await waiting.deliver();
	assert.equal(sent[0].attachments.length, 1);
});

test("a store that was out of reach only during the read does not make its file lost", async (t) => {
	const { env, during } = await storeFixture(t);
	await env.BUCKET.put("inbound/kept.eml", "kept");
	let reads = 0;
	const read = (failing) => () => {
		const get = () => env.BUCKET.get("inbound/kept.eml");
		// The config is loaded with the name not resolving, and again once it does: healthy before and after.
		return ++reads <= failing ? during("name", get) : get();
	};
	assert.equal(await (await app.foundOrGone(env, "inbound/kept.eml", read(1))).text(), "kept");
	assert.equal(reads, 2);
	reads = 0;
	await assert.rejects(app.foundOrGone(env, "inbound/kept.eml", read(9)), OUT_OF_REACH);
	assert.equal(reads, 3);
	assert.equal(await app.foundOrGone(env, "inbound/none.eml", () => env.BUCKET.get("inbound/none.eml")), null);
});

test("a lost file's failure is recorded whole or not at all, so the mail can always be taken back", async (t) => {
	const { env, scheduled, database, store, status } = await storeFixture(t);
	const waiting = await scheduled();
	store.clear();
	database.db.exec(`CREATE TRIGGER refuse_failed BEFORE UPDATE ON outbound_jobs WHEN NEW.status = 'failed'
		BEGIN SELECT RAISE(ABORT, 'secret detail'); END`);
	await assert.rejects(waiting.deliver());
	assert.deepEqual([status(waiting.messageId), waiting.job()], ["queued", "sending"]);
	database.db.exec("DROP TRIGGER refuse_failed; UPDATE outbound_jobs SET updated_at = 1");
	assert.equal((await app.cancelQueuedSend(env, "owner", waiting.messageId)).ok, true);
	assert.equal(status(waiting.messageId), "draft");
});

test("received mail whose raw message is out of reach is tried again, not dropped", async (t) => {
	const { env, during, all, store } = await storeFixture(t);
	const rawR2Key = "inbound/1-late.eml";
	const raw =
		"From: maya@example.net\r\nTo: owner@example.com\r\nSubject: Late\r\nMessage-ID: <late@example.net>\r\n\r\nHello";
	await env.BUCKET.put(rawR2Key, raw);
	assert.equal(store.size, 1);
	const deliver = () => app.processInboundMessage(env, { from: "maya@example.net", to: "owner@example.com", rawR2Key });
	for (const problem of ["name", "config"]) await during(problem, () => assert.rejects(deliver(), OUT_OF_REACH));
	await deliver();
	assert.deepEqual(
		all("SELECT subject, status FROM messages").map((row) => ({ ...row })),
		[{ subject: "Late", status: "received" }],
	);
});

test("a lost inline picture is named by its id, and the mail goes out once it is removed", async (t) => {
	const { env, draft, bucket, database, post, sent } = await fixture(t);
	const { id, files } = await draft();
	const lost = files["b.txt"];
	database.db
		.prepare("UPDATE message_attachments SET disposition = 'inline', content_id = 'logo' WHERE id = ?")
		.run(lost.id);
	await bucket.delete(lost.key);
	const send = () => post(app.sendRoute, "/api/send", { ...WEB, draftId: id });
	const refused = await send();
	assert.equal(refused.status, 409);
	assert.deepEqual(refused.body.missing, [lost.id]);
	assert.ok(await app.deleteMessageAttachment(env, id, lost.id));
	assert.equal((await send()).status, 200);
	assert.deepEqual(
		sent[0].attachments.map(({ filename }) => filename),
		["a.txt"],
	);
});

test("a copy whose twin lost its object is made from the bytes the original message still has", async (t) => {
	const { create, database, bucket, env, files } = await fixture(t);
	const content = "the report\n".repeat(20);
	const raw = [
		"From: Maya <maya@example.net>",
		"To: owner@example.com",
		"Subject: Report",
		"MIME-Version: 1.0",
		'Content-Type: multipart/mixed; boundary="b"',
		"",
		"--b",
		"Content-Type: text/plain",
		"",
		"See the report.",
		"--b",
		"Content-Type: text/plain",
		'Content-Disposition: attachment; filename="b.txt"',
		"Content-Transfer-Encoding: base64",
		"",
		btoa(content).replace(/.{76}/g, "$&\r\n"),
		"--b--",
		"",
	].join("\r\n");
	database.db.exec(`INSERT INTO messages
		(id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, raw_r2_key, created_at)
		VALUES ('m-1', 'owner', 'mbx', 'inbound', 'maya@example.net', 'owner@example.com', 'Report', 'received', 'inbound/m-1.eml', 1)`);
	await bucket.put("inbound/m-1.eml", raw);
	const parsed = await lib.parseRawMime(bytes(raw));
	const [stored] = await lib.storeMessageAttachments(env, "m-1", parsed.attachments, {
		validate: false,
		raw: { key: "inbound/m-1.eml", bytes: bytes(raw), status: "received" },
	});
	const forward = async () => {
		const result = await create({ ...BODY, attachments: [{ blobId: `att~${stored.id}` }] });
		assert.deepEqual(result.notCreated, {});
		return files(result.created.d.id)["b.txt"].key;
	};
	const first = await forward();
	assert.equal(await forward(), first, "the same bytes are stored once");
	await bucket.delete(first);
	const third = await forward();
	assert.notEqual(third, first);
	assert.equal(await (await bucket.get(third)).text(), content);
});

test("a send whose file is lost is stopped with the file's name and the draft stays: web and JMAP", async (t) => {
	const { draft, bucket, submit, post, status, sent, count } = await fixture(t);
	const { id, files } = await draft();
	await bucket.delete(files["b.txt"].key);

	const { s } = (await submit(id)).notCreated;
	assert.equal(s.type, "forbidden");
	assert.match(s.description, LOST);

	const answer = await post(app.sendRoute, "/api/send", { ...WEB, draftId: id });
	assert.equal(answer.status, 409);
	assert.equal(answer.body.code, "ATTACHMENT_MISSING");
	assert.match(answer.body.error, LOST);

	assert.equal(sent.length, 0);
	assert.equal(status(id), "draft");
	assert.equal(count("messages"), 1);
});

test("a normal send reads each file once and asks the bucket for nothing else", async (t) => {
	const { draft, bucket, submit, sent } = await fixture(t);
	const { id } = await draft();
	const get = t.mock.method(bucket, "get");
	const head = t.mock.method(bucket, "head");
	assert.deepEqual((await submit(id)).notCreated, {});
	assert.equal(sent[0].attachments.length, 2);
	// Taking the draft away asks once whether a database restore is under way.
	const files = get.mock.calls.filter(({ arguments: [key] }) => key !== "system/backup-restore.json");
	assert.deepEqual([files.length, get.mock.callCount(), head.mock.callCount()], [2, 3, 0]);
});

test("a send that waited stops when its file is lost, says which, and goes back to Drafts: schedule and Send now", async (t) => {
	const { env, bucket, files, queued, sent, status, all } = await fixture(t);
	const waiting = async () => {
		queued.length = 0;
		const { messageId } = await app.sendEmail(env, {
			userId: "owner",
			mailboxId: "mbx",
			from: "owner@example.com",
			to: "to@example.net",
			subject: "Later",
			text: "Hi",
			scheduledAt: new Date(Date.now() + 60_000),
			attachments: ["a.txt", "b.txt"].map((filename) => ({
				filename,
				type: "text/plain",
				content: bytes(filename),
				disposition: "attachment",
			})),
		});
		await bucket.delete(files(messageId)["b.txt"].key);
		return messageId;
	};
	const deliveries = [
		(id) => app.sendQueuedNow(env, "owner", id),
		() => {
			const message = queued.find(({ kind }) => kind === "email.scheduled");
			return app.processOutboundQueue(env, { ...message, scheduledAt: new Date(Date.now() - 1000).toISOString() });
		},
	];
	for (const deliver of deliveries) {
		const id = await waiting();
		await assert.rejects(async () => deliver(id), LOST);
		assert.equal(status(id), "failed");
		const [job] = all("SELECT status, error FROM outbound_jobs WHERE message_id = ?", id);
		assert.equal(job.status, "failed");
		assert.match(job.error, LOST);
		// The queue tries a failed message again: nothing more happens.
		await deliver(id).catch(() => {});
		assert.equal(sent.length, 0);
		assert.deepEqual(await app.cancelQueuedSend(env, "owner", id), { ok: true, draftId: id });
		assert.equal(status(id), "draft");
	}
});

test("a queued send the bucket cannot answer for now stays queued", async (t) => {
	const { env, bucket, queued, all, sent } = await fixture(t);
	const { messageId } = await app.sendEmail(env, {
		userId: "owner",
		mailboxId: "mbx",
		from: "owner@example.com",
		to: "to@example.net",
		subject: "Later",
		text: "Hi",
		scheduledAt: new Date(Date.now() + 60_000),
		attachments: [{ filename: "a.txt", type: "text/plain", content: bytes("a"), disposition: "attachment" }],
	});
	const get = t.mock.method(bucket, "get", async () => {
		throw new Error("storage is down");
	});
	const message = { ...queued[0], scheduledAt: new Date(Date.now() - 1000).toISOString() };
	await assert.rejects(app.processOutboundQueue(env, message), /storage is down/);
	assert.equal(all("SELECT status FROM outbound_jobs WHERE message_id = ?", messageId)[0].status, "queued");
	get.mock.restore();
	await app.processOutboundQueue(env, message);
	assert.equal(sent[0].attachments.length, 1);
});

test("the assistant's draft: a lost file stops the review and the confirmed send, by name, and both can go on", async (t) => {
	const { env, draft, bucket, database, sent, status, all } = await fixture(t);
	const { id, files } = await draft();
	database.db
		.prepare(
			"INSERT INTO agent_draft_metadata (draft_id, mailbox_id, origin, revision, created_at) VALUES (?, 'mbx', 'mcp', 1, 1)",
		)
		.run(id);
	const { approvalId } = await app.requestAgentSend(env, OWNER, id, 1);
	const { key } = files["b.txt"];
	await bucket.delete(key);
	await assert.rejects(app.confirmAgentSend(env, OWNER, approvalId), LOST);
	await assert.rejects(app.requestAgentSend(env, OWNER, id, 1), LOST);
	const review = await app.getAgentSendRequest(env, OWNER, approvalId);
	assert.equal(review.stale, true);
	assert.match(review.problem, LOST);
	assert.equal(sent.length, 0);
	assert.equal(status(id), "draft");
	assert.equal(all("SELECT status FROM agent_send_approvals")[0].status, "pending");

	// Back in storage, but gone again right after the approval was checked: the bytes that were checked are sent.
	await bucket.put(key, "second");
	const get = bucket.get.bind(bucket);
	let reads = 0;
	t.mock.method(bucket, "get", async (...args) => (++reads > 2 ? null : get(...args)));
	assert.equal((await app.confirmAgentSend(env, OWNER, approvalId)).status, "sent");
	assert.equal(sent[0].attachments.length, 2);
});

const IMPORT = [
	"From: owner@example.com",
	"To: to@example.net",
	"Subject: Imported",
	"MIME-Version: 1.0",
	'Content-Type: multipart/mixed; boundary="b"',
	"",
	"--b",
	"Content-Type: text/plain",
	"",
	"Hello",
	...["a.txt", "b.txt"].flatMap((name) => [
		"--b",
		"Content-Type: text/plain",
		`Content-Disposition: attachment; filename="${name}"`,
		"",
		name,
	]),
	"--b--",
	"",
].join("\r\n");

const importOne = async ({ calls, upload }, content = IMPORT) => {
	const blobId = await upload(content, "message/rfc822", "mail.eml");
	const emails = { i: { blobId, mailboxIds: { "mbx~drafts": true } } };
	return async (extra = {}) => {
		const args = { accountId: "owner", emails: { ...extra, ...emails } };
		const [[method, result]] = await calls([["Email/import", args, "i"]]);
		assert.equal(method, "Email/import", JSON.stringify(result));
		return result;
	};
};

test("Email/import stores the message with all its files or not at all, and never answers a raw error", async (t) => {
	const base = await fixture(t);
	const { bucket, env, state, count, files } = base;
	const run = await importOne(base);
	const before = await state();
	const refused = { type: "serverFail", description: "The draft could not be saved" };
	const put = failNthFile(t, bucket, 2);
	assert.deepEqual((await run()).notCreated.i, refused);
	assert.deepEqual(await state(), before);
	put.mock.restore();

	const prepare = env.DB.prepare.bind(env.DB);
	const fail = async () => {
		throw new Error("D1_ERROR: secret detail");
	};
	const failing = { bind: () => failing, run: fail, all: fail, raw: fail, first: fail };
	const broken = t.mock.method(env.DB, "prepare", (sql) =>
		/inner join "domains".*where "mailboxes"."id" = \?/is.test(sql) ? failing : prepare(sql),
	);
	assert.deepEqual((await run()).notCreated.i, refused);
	broken.mock.restore();
	assert.equal(count("messages"), 0);

	const stranger = await importOne(base, IMPORT.replace("owner@example.com", "else@example.net"));
	assert.deepEqual((await stranger()).notCreated.i, {
		type: "forbidden",
		description: "Sender address does not match the selected mailbox",
	});

	const { created } = await run();
	assert.deepEqual(Object.keys(files(created.i.id)), ["a.txt", "b.txt"]);
	assert.ok(created.i.blobId && created.i.threadId && created.i.size);
});

test("a draft that is stored but cannot be read back is answered with its id, and the call keeps its other answers", async (t) => {
	const base = await fixture(t);
	const { env, calls, email, count, all } = base;
	const prepare = env.DB.prepare.bind(env.DB);
	const fail = async () => {
		throw new Error("D1_ERROR: secret detail");
	};
	const failing = { bind: () => failing, run: fail, all: fail, raw: fail, first: fail };
	let failures = 0;
	const inserted = () => count("messages") > 0;
	const breakReadBack = () =>
		t.mock.method(env.DB, "prepare", (sql) => {
			// The first whole-row read by id once there is a message: the read-back.
			if (
				failures === 0 &&
				inserted() &&
				/^select .*"text_body".* from "messages" where "messages"."id" (in|=)/is.test(sql)
			) {
				failures += 1;
				return failing;
			}
			return prepare(sql);
		});
	const broken = breakReadBack();
	const create = {
		a: email(BODY),
		b: email({ ...BODY, from: [{ email: "else@example.net" }] }),
		c: email(BODY),
	};
	const [[method, result]] = await calls([["Email/set", { accountId: "owner", create }, "c"]]);
	broken.mock.restore();
	assert.equal(method, "Email/set", JSON.stringify(result));
	assert.equal(failures, 1);
	assert.deepEqual(Object.keys(result.created.a), ["id"]);
	assert.ok(result.created.c.threadId);
	assert.equal(result.notCreated.b.type, "forbidden");
	assert.deepEqual(
		all("SELECT id FROM messages ORDER BY rowid").map(({ id }) => id),
		[result.created.a.id, result.created.c.id],
	);

	const run = await importOne(base);
	failures = 0;
	const again = breakReadBack();
	const imported = await run();
	again.mock.restore();
	assert.equal(failures, 1);
	assert.deepEqual(Object.keys(imported.created.i), ["id"]);
});

/** The reads a new state is made from: the account's place in the change log, and the rows after the old state. */
const STATE_READS = [
	["where the log is", /from mail_change_state s left join json_each/i],
	["the rows since", /from mail_changes\s+where.*limit 1000/is],
];
for (const [what, pattern] of STATE_READS)
	test(`a new state that cannot be read (${what}) keeps the answers, and the client looks again`, async (t) => {
		const { env, calls, email, count } = await fixture(t);
		const prepare = env.DB.prepare.bind(env.DB);
		const fail = async () => {
			throw new Error("D1_ERROR: secret detail");
		};
		const failing = { bind: () => failing, run: fail, all: fail, raw: fail, first: fail };
		const [[, { state }]] = await calls([["Email/get", { accountId: "owner", ids: [] }, "g"]]);
		let failures = 0;
		const broken = t.mock.method(env.DB, "prepare", (sql) => {
			// Once: the session's own state at the end of the request reads the same.
			if (failures > 0 || count("messages") === 0 || !pattern.test(sql)) return prepare(sql);
			failures += 1;
			return failing;
		});
		const [[method, result]] = await calls([["Email/set", { accountId: "owner", create: { d: email(BODY) } }, "c"]]);
		broken.mock.restore();
		assert.equal(method, "Email/set", JSON.stringify(result));
		assert.equal(failures, 1);
		assert.ok(result.created.d.id);
		assert.deepEqual([result.oldState, result.newState], [state, state]);
	});

/** The fixture with the composer's routes for a saved draft, and a message as another app writes one. */
async function pictureDrafts(t) {
	const base = await fixture(t);
	const { env, create, calls, upload, all, stored, post } = base;
	const request = async (route, method, id, body, path = `/api/drafts/${id}`, params = { id }) => {
		const response = await route(
			new Request(`${ORIGIN}${path}`, {
				method,
				headers: { "Content-Type": "application/json", Origin: ORIGIN },
				body: body && JSON.stringify(body),
			}),
			{ params: Promise.resolve(params) },
		);
		return { status: response.status, body: await response.json() };
	};
	const htmlOf = (id) => all("SELECT html_body AS html FROM messages WHERE id = ?", id)[0].html;
	const file = async (name, type, cid) => ({ blobId: await upload(name, type, name), type, name, cid });
	/** A shown picture, one no file answers, and a file beside them. */
	const original = async () => {
		const result = await create({
			htmlBody: [{ partId: "t", type: "text/html" }],
			bodyValues: { t: { value: '<p>Plan</p><img src="cid:plan@x"><img src="cid:orphan@gone">' } },
			attachments: [await file("plan.png", "image/png", "plan@x"), await file("notes.txt", "text/plain")],
		});
		return stored(result).id;
	};
	const removeFile = async (id, name) => {
		const attachmentId = base.files(id)[name].id;
		const path = `/api/drafts/${id}/attachments/${attachmentId}`;
		const answer = await request(app.draftFileRoute, "DELETE", id, undefined, path, { id, attachmentId });
		assert.equal(answer.status, 200, JSON.stringify(answer.body));
	};
	/** What the composer holds once it has shown a stored draft: its autosave and its Send carry this. */
	const composerHtml = async (id) => {
		const { draft } = (await request(app.draftGet, "GET", id)).body;
		return inBrowser(() => {
			const pictures = composer.composerPictures(id, draft.attachments);
			const { body, quoted } = composer.splitStoredDraftHtml(draft.htmlBody, draft.textBody);
			const editor = window.document.createElement("div");
			editor.innerHTML = composer.displayedPictureHtml(body, pictures);
			return composer.joinQuotedHtml(composer.editorPictureHtml(editor, pictures), quoted);
		});
	};
	const save = async (id, html, more) => {
		const fields = { mailboxId: "mbx", from: "owner@example.com", to: "to@example.net", subject: "Draft", html };
		const answer = await request(app.draftRoute, "PATCH", id, { ...fields, ...more });
		assert.equal(answer.status, 200, JSON.stringify(answer.body));
	};
	/** Sends from the composer and gives what reached the provider. */
	const webSend = async (draftId, html) => {
		const answer = await post(app.sendRoute, "/api/send", { ...WEB, draftId, html });
		assert.equal(answer.status, 200, JSON.stringify(answer.body));
		return base.sent.at(-1);
	};
	const appSend = async (id) => {
		const submitted = await base.submit(id);
		assert.deepEqual(submitted.notCreated, {}, JSON.stringify(submitted.notCreated));
		return base.sent.at(-1);
	};
	const writtenByAnotherApp = async (source) => {
		if (!source.raw) return stored(await create(otherAppBody(source, await upload("png", "image/png", "p.png")))).id;
		const raw = source.raw.replace("member@example.com", "owner@example.com");
		const blobId = await upload(raw, "message/rfc822", "mail.eml");
		const emails = { i: { blobId, mailboxIds: { "mbx~drafts": true } } };
		const [[, result]] = await calls([["Email/import", { accountId: "owner", emails }, "i"]]);
		assert.deepEqual(result.notCreated, {});
		return result.created.i.id;
	};
	const drop = { htmlOf, original, removeFile, composerHtml, save, webSend, appSend, writtenByAnotherApp };
	return { ...base, env, request, ...drop };
}

test("another app's draft keeps its pictures and their files through Kite's composer", async (t) => {
	const { htmlOf, composerHtml, save, webSend, appSend, writtenByAnotherApp } = await pictureDrafts(t);
	for (const [name, source] of OTHER_APP_DRAFTS)
		await t.test(name, async (t) => {
			const id = await writtenByAnotherApp(source);
			const main = onMain(htmlOf(id));
			// The same draft again, submitted as the app wrote it: its files go as they do on main.
			const { attachments } = await appSend(await writtenByAnotherApp(source));
			// Main's own sanitizer takes this one address; every other reference is in what main holds.
			if (name !== "angle brackets in the reference") assert.match(main, /<img [^>]*src="cid:/);
			if (source.kept) assert.ok(main.includes(`src="${source.kept}"`), main);

			await t.test("Send before any autosave carries it too", async () => {
				const fresh = await writtenByAnotherApp(source);
				assert.equal((await webSend(fresh, await composerHtml(fresh))).html, main);
			});

			await t.test("an untouched autosave stores what main would", async () => {
				await save(id, await composerHtml(id));
				assert.equal(htmlOf(id), main || null);
				// Opened and saved a second time, it is the same text.
				await save(id, await composerHtml(id));
				assert.equal(htmlOf(id), main || null);
			});
			await t.test("Send carries the same HTML and the same files", async () => {
				const sent = await webSend(id, await composerHtml(id));
				assert.deepEqual({ html: sent.html, attachments: sent.attachments }, { html: main, attachments });
			});
		});
});

test("a removed file's picture goes with it, whichever way the draft is sent", async (t) => {
	const { htmlOf, original, removeFile, save, webSend, appSend } = await pictureDrafts(t);
	const id = await original();
	const written = htmlOf(id);
	const shown = '<p>Plan</p><img src="cid:orphan@gone">';

	await removeFile(id, "notes.txt");
	assert.equal(htmlOf(id), written);
	await removeFile(id, "plan.png");
	assert.equal(htmlOf(id), shown);

	// Another tab still shows the removed picture: neither its autosave nor its Send brings it back.
	await t.test("a composer that still holds it saves", async () => {
		await save(id, written);
		assert.equal(htmlOf(id), shown);
	});
	await t.test("a composer that still holds it sends", async () => {
		assert.equal((await webSend(id, written)).html, shown);
	});
	// Last: a submission moves the draft to Sent.
	await t.test("a mail app submits it", async () => assert.equal((await appSend(id)).html, shown));
});

/** Spellings the lookup does not follow, of the file `p.png` with the Content-ID `plan@x`. */
const UNFOLLOWED = ["cid:PLAN@x", "cid:%3Cplan@x%3E", "cid:p.png"];

for (const beside of [false, true])
	for (const reference of UNFOLLOWED) {
		const what = `${reference}${beside ? " beside a picture that names the other file" : ""}`;
		test(`a picture deleted and brought back by undo stays: ${what}`, async (t) => {
			const { create, upload, stored, htmlOf, save, webSend } = await pictureDrafts(t);
			const attach = async (name, cid) => ({
				blobId: await upload(name, "image/png", name),
				type: "image/png",
				name,
				cid,
				disposition: "inline",
			});
			const other = beside ? '<img src="cid:logo@x">' : "";
			const written = `<p>Room</p><img src="${reference}">${other}`;
			const result = await create({
				htmlBody: [{ partId: "t", type: "text/html" }],
				bodyValues: { t: { value: written } },
				attachments: [await attach("p.png", "plan@x"), ...(beside ? [await attach("logo.png", "logo@x")] : [])],
			});
			const id = stored(result).id;

			await save(id, `<p>Room</p>${other}`);
			await t.test("in the send of a tab that still shows it", async () => {
				assert.equal((await webSend(id, written)).html, written);
			});
			await t.test("in the autosave after Ctrl+Z", async () => {
				await save(id, written);
				assert.equal(htmlOf(id), written);
			});
		});
	}

for (const reference of UNFOLLOWED)
	test(`a picture another picture of the same file already names stays after undo: ${reference}`, async (t) => {
		const { create, upload, stored, htmlOf, save, webSend } = await pictureDrafts(t);
		const attach = async (name, cid) => ({
			blobId: await upload(name, "image/png", name),
			type: "image/png",
			name,
			cid,
			disposition: "inline",
		});
		const followed = '<p>Room</p><img src="cid:plan@x">';
		const written = `${followed}<img src="${reference}">`;
		const result = await create({
			htmlBody: [{ partId: "t", type: "text/html" }],
			bodyValues: { t: { value: written } },
			attachments: [await attach("p.png", "plan@x")],
		});
		const id = stored(result).id;

		await save(id, followed);
		assert.equal(htmlOf(id), followed);
		await save(id, written);
		assert.equal(htmlOf(id), written);
		assert.equal((await webSend(id, written)).html, written);
	});

test("a late save after a removal drops the picture once every file left is named", async (t) => {
	const { create, upload, stored, htmlOf, removeFile, save, webSend, sent } = await pictureDrafts(t);
	const attach = async (name, cid) => ({ blobId: await upload(name, "image/png", name), type: "image/png", name, cid });
	const written = '<img src="cid:plan@x"><img src="cid:logo@x">';
	const result = await create({
		htmlBody: [{ partId: "t", type: "text/html" }],
		bodyValues: { t: { value: written } },
		attachments: [await attach("plan.png", "plan@x"), await attach("logo.png", "logo@x")],
	});
	const id = stored(result).id;
	await removeFile(id, "plan.png");

	await save(id, written);
	assert.equal(htmlOf(id), '<img src="cid:logo@x">');
	assert.equal((await webSend(id, written)).html, '<img src="cid:logo@x">');
	// A file that only comes with the request is not one of the draft's: the other app's reference cannot mean it.
	const form = new FormData();
	for (const [name, value] of Object.entries({ ...WEB, draftId: id, html: written })) form.set(name, value);
	form.set("attachments", new File(["notes"], "late.txt", { type: "text/plain" }));
	const answer = await app.sendRoute(new Request(`${ORIGIN}/api/send`, { method: "POST", body: form }));
	assert.equal(answer.status, 200, await answer.text());
	assert.equal(sent.at(-1).html, '<img src="cid:logo@x">');
});

test("a late save keeps a reference while a file no picture names could be the one it means", async (t) => {
	const { original, htmlOf, removeFile, save } = await pictureDrafts(t);
	const id = await original();
	const written = htmlOf(id);
	await removeFile(id, "plan.png");

	// The case that stays possible: notes.txt is named by no picture, so the removed one is not told apart.
	await save(id, written);
	assert.equal(htmlOf(id), written);
});

test("a removal that cannot clean the draft keeps the file, and a second one does both", async (t) => {
	const { database, htmlOf, original, files, removeFile } = await pictureDrafts(t);
	const id = await original();
	const written = htmlOf(id);
	database.db.exec("CREATE TRIGGER refuse BEFORE UPDATE OF html_body ON messages BEGIN SELECT RAISE(ABORT, 'no'); END");

	await assert.rejects(removeFile(id, "plan.png"));
	assert.deepEqual([htmlOf(id), "plan.png" in files(id)], [written, true]);
	database.db.exec("DROP TRIGGER refuse");
	await removeFile(id, "plan.png");
	assert.deepEqual([htmlOf(id), "plan.png" in files(id)], ['<p>Plan</p><img src="cid:orphan@gone">', false]);
});

test("a save that comes in while a file is removed is the text that gets cleaned", async (t) => {
	const { database, env, htmlOf, original, removeFile } = await pictureDrafts(t);
	const id = await original();
	const newer = '<p>Newer</p><img src="cid:plan@x">';
	const prepare = env.DB.prepare.bind(env.DB);
	let saved = false;
	// The save lands between reading the stored text and writing the cleaned one.
	t.mock.method(env.DB, "prepare", (statement) => {
		if (!saved && /^update "messages" set "html_body"/.test(statement)) {
			saved = true;
			database.db.prepare("UPDATE messages SET html_body = ? WHERE id = ?").run(newer, id);
		}
		return prepare(statement);
	});

	await removeFile(id, "plan.png");
	assert.deepEqual([saved, htmlOf(id)], [true, "<p>Newer</p>"]);
});

test("two removals at once of files that share a Content-ID take their picture out", async (t) => {
	const { database, env, htmlOf, create, upload, files, removeFile, stored } = await pictureDrafts(t);
	const twin = async (name) => ({
		blobId: await upload(name, "image/png", name),
		type: "image/png",
		name,
		cid: "twin@x",
	});
	const result = await create({
		htmlBody: [{ partId: "t", type: "text/html" }],
		bodyValues: { t: { value: '<p>Twins</p><img src="cid:twin@x">' } },
		attachments: [await twin("a.png"), await twin("b.png")],
	});
	const id = stored(result).id;

	const prepare = env.DB.prepare.bind(env.DB);
	// The other removal saw this file and so left the picture; it is done just before this one deletes.
	t.mock.method(env.DB, "prepare", (statement) => {
		if (/^delete from "message_attachments"/.test(statement))
			database.db.prepare("DELETE FROM message_attachments WHERE message_id = ? AND filename = 'b.png'").run(id);
		return prepare(statement);
	});

	await removeFile(id, "a.png");
	assert.deepEqual([htmlOf(id), Object.keys(files(id))], ["<p>Twins</p>", []]);
});

test("a draft that keeps changing keeps the file, so that removing it again can clean it", async (t) => {
	const { database, env, htmlOf, original, files, removeFile } = await pictureDrafts(t);
	const id = await original();
	const prepare = env.DB.prepare.bind(env.DB);
	let saves = 0;
	// Every cleaned text is written too late: another save has come in each time.
	t.mock.method(env.DB, "prepare", (statement) => {
		if (/^update "messages" set "html_body"/.test(statement))
			database.db
				.prepare("UPDATE messages SET html_body = ? WHERE id = ?")
				.run(`<p>${(saves += 1)}</p><img src="cid:plan@x">`, id);
		return prepare(statement);
	});

	await assert.rejects(removeFile(id, "plan.png"));
	assert.deepEqual([htmlOf(id), "plan.png" in files(id)], ['<p>3</p><img src="cid:plan@x">', true]);
});

test("a removed file takes its picture out of a draft whose text stands in the Mail store", async (t) => {
	const { database, bucket, original, files, removeFile } = await pictureDrafts(t);
	const id = await original();
	const written = '<p>Plan</p><img src="cid:plan@x"><img src="cid:orphan@gone">';
	const kept = '<p>Plan</p><img src="cid:orphan@gone">';
	const key = `bodies/${id}.html`;
	await bucket.put(key, written, { httpMetadata: { contentType: "text/html; charset=utf-8" } });
	database.db
		.prepare("UPDATE messages SET html_body = NULL, html_body_key = ?, body_size = ?, text_body = ? WHERE id = ?")
		.run(key, bytes(written).byteLength, app.derivedTextBody(written), id);

	await removeFile(id, "plan.png");
	assert.equal(await (await bucket.get(key)).text(), kept);
	const after = database.db
		.prepare(
			"SELECT html_body AS html, html_body_key AS key, body_size AS size, text_body AS text FROM messages WHERE id = ?",
		)
		.get(id);
	assert.deepEqual([after.html, after.key, "plan.png" in files(id)], [null, key, false]);
	// The derived text follows the HTML it was made from, and the size counts the HTML alone.
	assert.deepEqual([after.text, after.size], [app.derivedTextBody(kept), bytes(kept).byteLength]);
});

test("a removed file leaves an offloaded draft's own text alone, and its size counts both bodies", async (t) => {
	const { database, bucket, create, upload, stored, files, removeFile } = await pictureDrafts(t);
	const written = '<p>Plan</p><img src="cid:plan@x">';
	const kept = "<p>Plan</p>";
	const result = await create({
		textBody: [{ partId: "plain", type: "text/plain" }],
		htmlBody: [{ partId: "html", type: "text/html" }],
		bodyValues: { plain: { value: "Plan text" }, html: { value: written } },
		attachments: [
			{
				blobId: await upload("png", "image/png", "plan.png"),
				type: "image/png",
				name: "plan.png",
				cid: "plan@x",
			},
		],
	});
	const { id } = stored(result);
	const key = `bodies/${id}.html`;
	await bucket.put(key, written, { httpMetadata: { contentType: "text/html; charset=utf-8" } });
	database.db
		.prepare("UPDATE messages SET html_body = NULL, html_body_key = ?, body_size = 9 WHERE id = ?")
		.run(key, id);

	await removeFile(id, "plan.png");
	assert.equal(await (await bucket.get(key)).text(), kept);
	const after = database.db
		.prepare(
			"SELECT html_body AS html, html_body_key AS key, body_size AS size, text_body AS text FROM messages WHERE id = ?",
		)
		.get(id);
	assert.deepEqual([after.html, after.key, "plan.png" in files(id)], [null, key, false]);
	assert.deepEqual([after.text, after.size], ["Plan text", bytes("Plan text").byteLength + bytes(kept).byteLength]);
});

test("a removal whose row update fails repairs the row on the second try", async (t) => {
	const { database, env, bucket, original, files, removeFile } = await pictureDrafts(t);
	const id = await original();
	const written = '<p>Plan</p><img src="cid:plan@x"><img src="cid:orphan@gone">';
	const kept = '<p>Plan</p><img src="cid:orphan@gone">';
	const key = `bodies/${id}.html`;
	await bucket.put(key, written, { httpMetadata: { contentType: "text/html; charset=utf-8" } });
	database.db
		.prepare("UPDATE messages SET html_body = NULL, html_body_key = ?, body_size = ?, text_body = ? WHERE id = ?")
		.run(key, bytes(written).byteLength, app.derivedTextBody(written), id);
	const prepare = env.DB.prepare.bind(env.DB);
	let failed = false;
	t.mock.method(env.DB, "prepare", (statement) => {
		if (!failed && /update "messages"\s+set\s+"text_body" = \?, "body_size" = \?/.test(statement)) {
			failed = true;
			throw new Error("D1_ERROR: secret detail");
		}
		return prepare(statement);
	});

	await assert.rejects(removeFile(id, "plan.png"));
	assert.deepEqual([failed, await (await bucket.get(key)).text(), "plan.png" in files(id)], [true, written, true]);
	const row = database.db.prepare("SELECT body_size AS size, text_body AS text FROM messages WHERE id = ?").get(id);
	assert.deepEqual([row.text, row.size], [app.derivedTextBody(written), bytes(written).byteLength]);

	await removeFile(id, "plan.png");
	const after = database.db
		.prepare(
			"SELECT html_body AS html, html_body_key AS key, body_size AS size, text_body AS text FROM messages WHERE id = ?",
		)
		.get(id);
	assert.deepEqual([after.html, after.key, "plan.png" in files(id)], [null, key, false]);
	assert.deepEqual([after.text, after.size], [app.derivedTextBody(kept), bytes(kept).byteLength]);
});

/** A draft whose HTML stands in the Mail store, with its derived text or the person's own text. */
async function offloadedDraft(t, ownText = null) {
	const base = await pictureDrafts(t);
	const { database, bucket, create, upload, stored, original } = base;
	const written = '<p>Plan</p><img src="cid:plan@x"><img src="cid:orphan@gone">';
	const kept = '<p>Plan</p><img src="cid:orphan@gone">';
	let id;
	if (ownText === null) id = await original();
	else {
		const result = await create({
			textBody: [{ partId: "plain", type: "text/plain" }],
			htmlBody: [{ partId: "html", type: "text/html" }],
			bodyValues: { plain: { value: ownText }, html: { value: written } },
			attachments: [
				{
					blobId: await upload("png", "image/png", "plan.png"),
					type: "image/png",
					name: "plan.png",
					cid: "plan@x",
				},
			],
		});
		id = stored(result).id;
	}
	const key = `bodies/${id}.html`;
	const text = ownText ?? app.derivedTextBody(written);
	await bucket.put(key, written, { httpMetadata: { contentType: "text/html; charset=utf-8" } });
	database.db
		.prepare("UPDATE messages SET html_body = NULL, html_body_key = ?, body_size = ?, text_body = ? WHERE id = ?")
		.run(key, bytes(written).byteLength, text, id);
	return { ...base, id, key, written, kept };
}

test("a draft deleted while its offloaded picture is taken out leaves no object behind", async (t) => {
	const { id, key, bucket, database, env, files, request } = await offloadedDraft(t);
	const attachmentId = files(id)["plan.png"].id;
	const get = bucket.get.bind(bucket);
	let deleted = false;
	t.mock.method(env.BUCKET, "get", async (objectKey, ...rest) => {
		const object = await get(objectKey, ...rest);
		if (!deleted && objectKey === key) {
			deleted = true;
			const text = await object.text();
			database.db.prepare("DELETE FROM messages WHERE id = ?").run(id);
			await bucket.delete(key);
			return { text: async () => text };
		}
		return object;
	});

	const answer = await request(
		app.draftFileRoute,
		"DELETE",
		id,
		undefined,
		`/api/drafts/${id}/attachments/${attachmentId}`,
		{
			id,
			attachmentId,
		},
	);
	assert.deepEqual([deleted, answer.status, await bucket.get(key)], [true, 404, null]);
});

test("a save without HTML while an offloaded picture is taken out keeps the newer text", async (t) => {
	const { id, key, bucket, database, env, files, removeFile } = await offloadedDraft(t);
	const prepare = env.DB.prepare.bind(env.DB);
	let saved = false;
	t.mock.method(env.DB, "prepare", (statement) => {
		if (!saved && /update "messages"\s+set\s+"text_body" = \?, "body_size" = \?/.test(statement)) {
			saved = true;
			database.db.prepare("UPDATE messages SET text_body = ? WHERE id = ?").run("NEWER TEXT", id);
		}
		return prepare(statement);
	});

	await removeFile(id, "plan.png");
	assert.equal(saved, true);
	assert.equal(await (await bucket.get(key)).text(), '<p>Plan</p><img src="cid:orphan@gone">');
	const after = database.db.prepare("SELECT body_size AS size, text_body AS text FROM messages WHERE id = ?").get(id);
	assert.deepEqual(
		[after.text, after.size, "plan.png" in files(id)],
		["NEWER TEXT", bytes("NEWER TEXT").byteLength + bytes('<p>Plan</p><img src="cid:orphan@gone">').byteLength, false],
	);
});

test("a save with HTML while an offloaded picture is taken out leaves the row and object alone", async (t) => {
	const { id, key, bucket, database, env, removeFile, written } = await offloadedDraft(t);
	const savedHtml = "<p>Saved</p>";
	const prepare = env.DB.prepare.bind(env.DB);
	let saved = false;
	t.mock.method(env.DB, "prepare", (statement) => {
		if (!saved && /update "messages"\s+set\s+"text_body" = \?, "body_size" = \?/.test(statement)) {
			saved = true;
			database.db
				.prepare("UPDATE messages SET html_body = ?, text_body = ? WHERE id = ?")
				.run(savedHtml, "Saved text", id);
		}
		return prepare(statement);
	});

	await removeFile(id, "plan.png");
	assert.equal(saved, true);
	const after = database.db.prepare("SELECT html_body AS html, text_body AS text FROM messages WHERE id = ?").get(id);
	assert.deepEqual([after.html, after.text, await (await bucket.get(key)).text()], [savedHtml, "Saved text", written]);
});

test("an object write failure while taking out an offloaded picture is repaired by removing the file again", async (t) => {
	await t.test("with derived text", async (t) => {
		const { id, key, bucket, database, env, files, removeFile, kept, written } = await offloadedDraft(t);
		const put = bucket.put.bind(bucket);
		let failed = false;
		t.mock.method(env.BUCKET, "put", async (objectKey, ...rest) => {
			if (!failed && objectKey === key) {
				failed = true;
				throw new Error("storage is down");
			}
			return put(objectKey, ...rest);
		});

		await assert.rejects(removeFile(id, "plan.png"));
		assert.deepEqual([failed, await (await bucket.get(key)).text(), "plan.png" in files(id)], [true, written, true]);

		await removeFile(id, "plan.png");
		const after = database.db
			.prepare(
				"SELECT html_body AS html, html_body_key AS key, body_size AS size, text_body AS text FROM messages WHERE id = ?",
			)
			.get(id);
		assert.deepEqual([after.html, after.key, "plan.png" in files(id)], [null, key, false]);
		assert.deepEqual(
			[await (await bucket.get(key)).text(), after.text, after.size],
			[kept, app.derivedTextBody(kept), bytes(kept).byteLength],
		);
	});
	await t.test("with own text left out of the update", async (t) => {
		const { id, key, bucket, database, env, files, removeFile, kept, written } = await offloadedDraft(
			t,
			"Old own text",
		);
		database.db.exec(
			"CREATE TRIGGER no_own_text_write BEFORE UPDATE OF text_body ON messages BEGIN SELECT RAISE(ABORT, 'text_body written'); END",
		);
		const put = bucket.put.bind(bucket);
		let failed = false;
		t.mock.method(env.BUCKET, "put", async (objectKey, ...rest) => {
			if (!failed && objectKey === key) {
				failed = true;
				throw new Error("storage is down");
			}
			return put(objectKey, ...rest);
		});

		await assert.rejects(removeFile(id, "plan.png"));
		assert.deepEqual([failed, await (await bucket.get(key)).text(), "plan.png" in files(id)], [true, written, true]);

		await removeFile(id, "plan.png");
		const after = database.db
			.prepare(
				"SELECT html_body AS html, html_body_key AS key, body_size AS size, text_body AS text FROM messages WHERE id = ?",
			)
			.get(id);
		assert.deepEqual([after.html, after.key, "plan.png" in files(id)], [null, key, false]);
		assert.deepEqual(
			[await (await bucket.get(key)).text(), after.text, after.size],
			[kept, "Old own text", bytes("Old own text").byteLength + bytes(kept).byteLength],
		);
	});
});

test("a draft sent while its offloaded picture is taken out keeps its text and stored text", async (t) => {
	const { id, key, bucket, database, env, removeFile, written } = await offloadedDraft(t);
	const initial = database.db.prepare("SELECT body_size AS size, text_body AS text FROM messages WHERE id = ?").get(id);
	const prepare = env.DB.prepare.bind(env.DB);
	let sent = false;
	t.mock.method(env.DB, "prepare", (statement) => {
		if (!sent && /update "messages"\s+set\s+"text_body" = \?, "body_size" = \?/.test(statement)) {
			sent = true;
			database.db.prepare("UPDATE messages SET status = 'sent' WHERE id = ?").run(id);
		}
		return prepare(statement);
	});

	await removeFile(id, "plan.png");
	assert.equal(sent, true);
	const after = database.db
		.prepare("SELECT status, body_size AS size, text_body AS text FROM messages WHERE id = ?")
		.get(id);
	assert.deepEqual(
		[after.status, after.text, after.size, await (await bucket.get(key)).text()],
		["sent", initial.text, initial.size, written],
	);
});

test("a send that cannot read the stored text answers as out of reach and sends nothing", async (t) => {
	const { database, env, bucket, original, removeFile, post, sent } = await pictureDrafts(t);
	const id = await original();
	// While a file is named by no picture, nothing is dropped and the stored text is not read.
	await removeFile(id, "notes.txt");
	database.db
		.prepare("UPDATE messages SET text_body = 'Plan', html_body = NULL, html_body_key = ?, body_size = 9 WHERE id = ?")
		.run(`bodies/${id}.html`, id);
	const down = async () => {
		throw new Error("connection refused");
	};
	// The store answers neither the read nor the lookup beside it.
	for (const method of ["get", "head", "list"]) {
		const real = bucket[method].bind(bucket);
		t.mock.method(env.BUCKET, method, (key, ...rest) =>
			String(key?.prefix ?? key).startsWith("bodies/") ? down() : real(key, ...rest),
		);
	}

	const answer = await post(app.sendRoute, "/api/send", {
		...WEB,
		draftId: id,
		html: '<img src="cid:plan@x"><img src="cid:new@x">',
	});
	assert.deepEqual([answer.status, answer.body.code, sent.length], [503, "STORAGE_OUT_OF_REACH", 0]);
});

test("an autosave of what is stored does not count as an edit of an assistant draft", async (t) => {
	const { database, htmlOf, original, save, all } = await pictureDrafts(t);
	const id = await original();
	const written = htmlOf(id);
	const revision = () => all("SELECT revision FROM agent_draft_metadata WHERE draft_id = ?", id)[0].revision;
	await save(id, written);
	database.db.prepare("UPDATE messages SET html_body = ? WHERE id = ?").run(written, id);
	database.db
		.prepare(
			"INSERT INTO agent_draft_metadata (draft_id, mailbox_id, origin, revision, created_at) VALUES (?, 'mbx', 'mcp', 1, 1)",
		)
		.run(id);

	await save(id, written);
	assert.deepEqual([htmlOf(id), revision()], [written, 1]);
});

test("a forward the web composer saved names no picture without a file, however it is sent", async (t) => {
	const { htmlOf, original, removeFile, post, save, webSend, appSend } = await pictureDrafts(t);
	const quoted = '<div>Fwd</div><img src="cid:plan@x">';
	const forward = await post(app.draftsRoute, "/api/drafts", {
		...forwardOf(await original()),
		to: "to@example.net",
		html: `${quoted}<img src="cid:orphan@gone">`,
	});
	assert.equal(forward.status, 200, JSON.stringify(forward.body));
	const { id } = forward.body.draft;

	await t.test("as it is created", () => assert.equal(htmlOf(id), quoted));
	// From here on every file is named by a picture.
	await removeFile(id, "notes.txt");
	await t.test("after a later save that brings one in", async () => {
		await save(id, `${quoted}<img src="cid:gone@x">`);
		assert.equal(htmlOf(id), quoted);
	});
	await t.test("in the web send", async () => {
		assert.equal((await webSend(id, `${quoted}<img src="cid:orphan@gone">`)).html, quoted);
	});
	await t.test("in the submission", async () => assert.equal((await appSend(id)).html, quoted));
});

test("a forward leaves out the picture of a file that is lost", async (t) => {
	const { bucket, htmlOf, original, files, post, webSend, appSend } = await pictureDrafts(t);
	const source = await original();
	await bucket.delete(files(source)["plan.png"].key);
	const forward = await post(app.draftsRoute, "/api/drafts", {
		...forwardOf(source),
		to: "to@example.net",
		html: '<div>Fwd</div><img src="cid:plan@x">',
	});
	assert.equal(forward.status, 200, JSON.stringify(forward.body));
	const { id, missingAttachments } = forward.body.draft;

	assert.deepEqual([missingAttachments, htmlOf(id)], [["plan.png"], "<div>Fwd</div>"]);
	for (const mail of [await webSend(id, htmlOf(id)), await appSend(id)]) assert.equal(mail.html, "<div>Fwd</div>");
});

test("a forward that cannot be cleaned is not left behind", async (t) => {
	const { database, original, post, state } = await pictureDrafts(t);
	const source = await original();
	const before = await state();
	database.db.exec("CREATE TRIGGER refuse BEFORE UPDATE OF html_body ON messages BEGIN SELECT RAISE(ABORT, 'no'); END");

	await assert.rejects(
		post(app.draftsRoute, "/api/drafts", { ...forwardOf(source), html: '<img src="cid:orphan@gone">' }),
	);
	assert.deepEqual(await state(), before);
});
