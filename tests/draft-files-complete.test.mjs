import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { draftFixture, lib } from "./support/jmap-draft.mjs";
import { root } from "./support/modules-bundle.mjs";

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
			export { confirmAgentSend, requestAgentSend } from "./src/lib/agent/approvals/utils.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export { POST as sendRoute } from "./src/app/api/send/route.ts";
			export { POST as draftsRoute } from "./src/app/api/drafts/route.ts";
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
	t.mock.method(globalThis, "fetch", async (url, init) => {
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
	return { ...base, bucket, sent, queued, all, files, uploads, draft, post, submit, status, state };
}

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

	const forward = await post(app.draftsRoute, "/api/drafts", {
		mailboxId: "mbx",
		from: "owner@example.com",
		subject: "Fwd: Draft",
		text: "See below",
		forwardOfMessageId: original.id,
	});
	assert.equal(forward.status, 200, JSON.stringify(forward.body));
	assert.deepEqual(forward.body.draft.missingAttachments, ["b.txt"]);
	assert.deepEqual(Object.keys(files(forward.body.draft.id)), ["a.txt"]);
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

	const web = { from: "owner@example.com", to: "to@example.net", subject: "Two files", text: "Hi", mailboxId: "mbx" };
	const answer = await post(app.sendRoute, "/api/send", { ...web, draftId: id });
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
	assert.deepEqual([get.mock.callCount(), head.mock.callCount()], [2, 0]);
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

test("a new state that cannot be read keeps the answers: what was stored is told, and the client looks again", async (t) => {
	const { env, calls, email, count } = await fixture(t);
	const prepare = env.DB.prepare.bind(env.DB);
	const fail = async () => {
		throw new Error("D1_ERROR: secret detail");
	};
	const failing = { bind: () => failing, run: fail, all: fail, raw: fail, first: fail };
	const [[, { state }]] = await calls([["Email/get", { accountId: "owner", ids: [] }, "g"]]);
	let failures = 0;
	const buildState = t.mock.method(env.DB, "prepare", (sql) => {
		// The first read of the change log once the draft is stored.
		if (failures > 0 || !/^\s*(select|with).*mail_change/is.test(sql) || count("messages") === 0) return prepare(sql);
		failures += 1;
		return failing;
	});
	const [[method, result]] = await calls([["Email/set", { accountId: "owner", create: { d: email(BODY) } }, "c"]]);
	buildState.mock.restore();
	assert.equal(method, "Email/set", JSON.stringify(result));
	assert.equal(failures, 1);
	assert.ok(result.created.d.id);
	assert.deepEqual([result.oldState, result.newState], [state, state]);
});
