import assert from "node:assert/strict";
import test from "node:test";
import bcrypt from "bcryptjs";
import { app, DAY, HOUR, MINUTE, outageFixture, receive, waitingSend } from "./support/storage-outage.mjs";

/**
 * A file that is out of reach is never taken for one that is gone: downloads, Drive, the mailbox export and everything
 * that cleans up, through the real routes and jobs. Each is tried on Cloudflare and on the self-hosted server, while
 * the store is blocked, while its requests fail and while its settings cannot be read.
 */
const SITUATIONS = ["node", "cloudflare"].flatMap((runtime) =>
	["blocked", "network", "config"].map((outage) => ({ runtime, outage, name: `${runtime}, ${outage}` })),
);
const API_KEY = "epk_invented_key_for_outage_tests";
const OUT_OF_REACH = /The file storage cannot be reached right now/;
const HTML = `<p>${"A long letter. ".repeat(20)}</p>`;

/** The text of an answer, whatever its type. */
async function answerOf(response) {
	return { status: response.status, headers: response.headers, text: await response.text() };
}

function assertOutOfReach({ status, headers, text }, what) {
	assert.equal(status, 503, `${what}: ${text}`);
	assert.match(text, OUT_OF_REACH, what);
	assert.doesNotMatch(text, /secret detail/, what);
	assert.ok(Number(headers.get("retry-after")) > 0, `${what} says when to try again`);
	assert.match(headers.get("cache-control"), /no-store/, `${what} is not cached`);
}

/** A received mail with one file, whose bytes are part of the stored message, and a file with an object of its own. */
async function withMail(t, runtime) {
	const kite = await outageFixture(t, { runtime });
	await receive(kite);
	await kite.consume(kite.take(kite.waiting[0]));
	const [mail] = kite.all("SELECT id, raw_r2_key AS rawKey FROM messages");
	const [inRaw] = kite.all("SELECT id, r2_key AS key FROM message_attachments");
	assert.equal(inRaw.key, `raw:${inRaw.id}`);
	return { ...kite, mail, inRaw };
}

function addAttachment({ database, objects }, messageId, id, text = "own object") {
	const key = `attachments/${messageId}/${id}`;
	objects.put(key, text);
	database.db
		.prepare(
			`INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, created_at)
			 VALUES (?, ?, ?, 'text/plain', ?, ?, 1)`,
		)
		.run(id, messageId, `${id}.txt`, text.length, key);
	return key;
}

function addDriveItem({ database, objects }, id, { parentId = null, folder = false, trashedAt = null } = {}) {
	const key = folder ? null : `drive/${id}`;
	if (key) objects.put(key, "drive file");
	database.db
		.prepare(
			`INSERT INTO drive_items (id, owner_id, parent_id, kind, name, size, content_type, store_id, object_key, status, trashed_at, created_at, updated_at)
			 VALUES (?, 'owner', ?, ?, ?, ?, 'text/plain', ?, ?, 'ready', ?, 1, 1)`,
		)
		.run(id, parentId, folder ? "folder" : "file", `${id}.txt`, key ? 10 : 0, key && "sto_mail", key, trashedAt);
	return key;
}

async function addPublicLink({ database }, itemId) {
	const token = app.generateLinkToken();
	database.db
		.prepare("INSERT INTO drive_links (id, item_id, token_hash, expires_at, created_at) VALUES ('link', ?, ?, ?, 1)")
		.run(itemId, await app.hashLinkToken(token), Math.floor((Date.now() + DAY) / 1000));
	return token;
}

/** A message whose HTML is an object of its own, as large imported mail is stored. */
function addImported({ database, objects }, id) {
	const key = `bodies/${id}.html`;
	objects.put(key, HTML);
	database.db
		.prepare(
			`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, text_body, html_body_key, body_size, created_at)
			 VALUES (?, 'owner', 'mbx', 'inbound', 'jan@example.net', 'owner@example.com', ?, 'received', 'A long letter.', ?, ?, 1)`,
		)
		.run(id, `Letter ${id}`, key, HTML.length);
	return key;
}

const jmapDownload = (kite, blobId) => () =>
	app.handleJmapRequest(
		new Request(`https://kite.test/jmap/download/owner/${blobId}/file`, {
			headers: { Authorization: `Bearer ${API_KEY}` },
		}),
		kite.env,
	);

/** Every route that hands out stored bytes, with the object it reads. */
async function downloads(kite) {
	const { get, mail, inRaw, database } = kite;
	const own = addAttachment(kite, mail.id, "att-own");
	const drive = addDriveItem(kite, "drv-file");
	const token = await addPublicLink(kite, "drv-file");
	database.db
		.prepare(
			"INSERT INTO shared_attachment_links (id, attachment_id, expires_at, created_at) VALUES ('share', 'att-own', ?, 1)",
		)
		.run(Math.floor((Date.now() + DAY) / 1000));
	database.db
		.prepare(
			`INSERT INTO api_keys (id, user_id, name, prefix, key_hash, scopes, created_at) VALUES ('key', 'owner', 'Key', ?, ?, '["jmap"]', 1)`,
		)
		.run(API_KEY.slice(0, 12), bcrypt.hashSync(API_KEY, 4));
	const messageId = mail.id;
	return [
		["original source", () => get(app.originalRoute, { messageId }), mail.rawKey],
		["file in the message", () => get(app.attachmentRoute, { messageId, attachmentId: inRaw.id }), mail.rawKey],
		["file", () => get(app.attachmentRoute, { messageId, attachmentId: "att-own" }), own],
		["all files", () => get(app.zipRoute, { messageId }), own],
		["shared file", () => get(app.sharedFileRoute, { id: "share" }), own],
		["mail file in Drive", () => get(app.driveAttachmentRoute, { id: "att-own" }), own],
		["Drive file", () => get(app.driveFileRoute, { id: "drv-file" }), drive],
		["Drive preview", () => get(app.driveFileRoute, { id: "drv-file" }, "?inline=1"), drive],
		["public Drive link", () => get(app.publicDriveRoute, { token }), drive],
		["mail app: message", jmapDownload(kite, `msg~${messageId}`), null],
		["mail app: file", jmapDownload(kite, "att~att-own"), own],
	];
}

for (const { runtime, outage, name } of SITUATIONS) {
	test(`downloads answer 503 out of reach, 404 gone and the file again after (${name})`, async (t) => {
		const kite = await withMail(t, runtime);
		const routes = await downloads(kite);
		const healthy = new Map();
		for (const [what, ask] of routes) {
			const answer = await answerOf(await ask());
			assert.equal(answer.status, 200, `${what}: ${answer.text}`);
			healthy.set(what, answer.text);
		}
		kite.setOutage(outage);
		for (const [what, ask] of routes) assertOutOfReach(await answerOf(await ask()), what);
		kite.setOutage(null);
		for (const [what, ask] of routes) assert.equal((await answerOf(await ask())).text, healthy.get(what), what);
		for (const [what, ask, key] of routes) {
			if (!key) continue;
			const kept = kite.state.objects.get(`/mail/${key}`);
			kite.objects.remove(key);
			assert.equal((await answerOf(await ask())).status, 404, `${what}, really gone`);
			kite.state.objects.set(`/mail/${key}`, kept);
		}
	});

	test(`the mailbox export says what it could not read, and never stops halfway in silence (${name})`, async (t) => {
		const kite = await outageFixture(t, { runtime });
		const keys = Array.from({ length: 30 }, (_, index) => addImported(kite, `imported-${index}`));
		const ask = async () => answerOf(await kite.get(app.exportRoute, {}, "?mailboxId=mbx"));
		const whole = await ask();
		assert.equal(whole.status, 200, whole.text);
		assert.equal(whole.text.match(/^From /gm).length, 30);
		assert.equal(whole.headers.get("x-kite-text-only"), null);

		kite.setOutage(outage);
		kite.state.storeRequests = 0;
		const refused = await ask();
		assert.equal(refused.status, 503, refused.text);
		const body = JSON.parse(refused.text);
		assert.equal(body.code, "BODY_UNAVAILABLE");
		assert.equal(body.unread, 30);
		assert.match(body.error, /30/);
		assert.ok(Number(refused.headers.get("retry-after")) > 0);
		assert.ok(kite.state.storeRequests < 30, "it does not ask the store for every message in turn");

		kite.setOutage(null);
		assert.equal((await ask()).text, whole.text);
		kite.objects.remove(keys[3]);
		const partly = await ask();
		assert.equal(partly.status, 200);
		assert.equal(partly.headers.get("x-kite-text-only"), "1");
		assert.equal(partly.text.match(/^X-Kite-Body: text only/gm).length, 1);
	});

	test(`Drive keeps every file it cannot reach, and removes it once it can (${name})`, async (t) => {
		const kite = await withMail(t, runtime);
		addAttachment(kite, kite.mail.id, "att-own");
		const trashedAt = Math.floor((Date.now() - 31 * DAY) / 1000);
		addDriveItem(kite, "drv-folder", { folder: true, trashedAt });
		const inside = addDriveItem(kite, "drv-inside", { parentId: "drv-folder" });
		const old = addDriveItem(kite, "drv-old", { trashedAt });
		const chosen = addDriveItem(kite, "drv-chosen", { trashedAt });
		const items = () => kite.all("SELECT id FROM drive_items ORDER BY id").map(({ id }) => id);
		const before = items();
		const removeChosen = () => kite.post(app.driveBulkRoute, { action: "delete", ids: ["drv-chosen"] });
		const save = () => kite.post(app.driveSaveRoute, {}, { id: "att-own" });

		kite.setOutage(outage);
		// Only a store that is blocked, or whose settings are unknown, hides an object; a refused delete says so itself.
		const refused = await removeChosen();
		assert.equal(refused.status, 503, JSON.stringify(refused.body));
		assert.match(refused.body.error, /did not delete 1 file, so nothing was deleted from Drive\./);
		assert.equal(refused.body.code, "FILES_NOT_DELETED");
		const unsaved = await save();
		assert.equal(unsaved.status, 503, JSON.stringify(unsaved.body));
		await app.purgeDrive(kite.env);
		assert.deepEqual(items(), before);

		kite.setOutage(null);
		for (const key of [inside, old, chosen]) assert.ok(kite.objects.has(key), key);
		assert.ok((await save()).status < 300);
		assert.equal((await removeChosen()).status, 200);
		await app.purgeDrive(kite.env);
		assert.equal(items().length, 1, "the file saved from the mail");
		for (const key of [inside, old, chosen]) assert.ok(!kite.objects.has(key), key);
	});

	test(`the storage report counts nothing as missing, and reclaim and the sweep delete nothing (${name})`, async (t) => {
		const kite = await withMail(t, runtime);
		const { env, mail, objects } = kite;
		// The same file as in the message, once more as an object: what reclaim is there to free.
		const copy = addAttachment(kite, mail.id, "att-copy", "4000");
		const lone = addAttachment(kite, mail.id, "att-lone");
		objects.put("inbound/2026/01/01/orphan.eml", "nobody names this");
		const stored = () => [...kite.state.objects.keys()].sort();
		const before = stored();
		const rows = () => kite.all("SELECT id, r2_key, storage FROM message_attachments ORDER BY id");
		const rowsBefore = rows();
		const later = new Date(Date.now() + 30 * DAY);

		kite.setOutage(outage);
		const seen = await app.verifyAttachmentObjects(env);
		assert.deepEqual(seen.missing, []);
		assert.ok(seen.unreachable > 0);
		assert.equal((await app.startAttachmentJob(env, { id: "owner" }, { direction: "reclaim" })).ok, true);
		await kite.advance(2 * MINUTE);
		await app.sweepOrphanedRawMail(env, later).catch(() => {});
		assert.deepEqual(rows(), rowsBefore);

		kite.setOutage(null);
		assert.deepEqual(stored(), before);
		await kite.advance(HOUR);
		const { job } = await app.getAttachmentJobStatus(env);
		assert.equal(job.status, "completed");
		assert.ok(!objects.has(copy), "freed once the message could be read");
		assert.ok(objects.has(lone), "a file that is not in the message stays");
		const file = await kite.get(app.attachmentRoute, { messageId: mail.id, attachmentId: "att-copy" });
		assert.equal(await file.text(), "4000");
		assert.deepEqual(await app.verifyAttachmentObjects(env), { checked: 1, missing: [], unreachable: 0, refused: 0 });
		objects.remove(lone);
		const gone = [{ key: lone, messageIds: [mail.id] }];
		assert.deepEqual(await app.verifyAttachmentObjects(env), { checked: 1, missing: gone, unreachable: 0, refused: 0 });
	});

	test(`a message still opens while its list headers are out of reach, and unsubscribe says to try again (${name})`, async (t) => {
		const kite = await withMail(t, runtime);
		const open = () => kite.get(app.messageRoute, { messageId: kite.mail.id });
		const unsubscribe = () => kite.post(app.unsubscribeRoute, {}, { messageId: kite.mail.id });
		assert.equal((await unsubscribe()).status, 409, "it offers none");
		kite.setOutage(outage);
		const opened = await answerOf(await open());
		assert.equal(opened.status, 200, opened.text);
		const refused = await unsubscribe();
		assert.equal(refused.status, 503, JSON.stringify(refused.body));
		assert.match(refused.body.error, OUT_OF_REACH);
	});
}

test("reclaim counts a file it repaired before the store failed halfway a mail", async (t) => {
	const kite = await withMail(t, "cloudflare");
	kite.objects.remove(addAttachment(kite, kite.mail.id, "att-gone", "4000"));
	// Its name and size find it in the message.
	kite.database.db.exec("UPDATE message_attachments SET filename = 'q.txt' WHERE id = 'att-gone'");
	kite.state.outageFrom = `/mail/${addAttachment(kite, kite.mail.id, "att-later")}`;
	assert.equal((await app.startAttachmentJob(kite.env, { id: "owner" }, { direction: "reclaim" })).ok, true);
	const counts = async () => {
		const { status, done, converted, unmatched, failed } = (await app.getAttachmentJobStatus(kite.env)).job;
		return { status, done, converted, unmatched, failed };
	};
	await kite.advance(MINUTE);
	assert.deepEqual(await counts(), { status: "running", done: 1, converted: 1, unmatched: 0, failed: 0 });
	kite.state.outageFrom = null;
	kite.setOutage(null);
	await kite.advance(HOUR);
	assert.deepEqual(await counts(), { status: "completed", done: 2, converted: 1, unmatched: 1, failed: 0 });
});

test("a request to the assistant that a restore brings back gets no second reply", async (t) => {
	for (const runtime of ["node", "cloudflare"]) {
		await t.test(runtime, async (t) => {
			const kite = await outageFixture(t, { runtime });
			await receive(kite, { to: "assistant@example.com", from: "owner@example.com" });
			await kite.consume(kite.take(kite.waiting[0]));
			const [queued] = kite.all("SELECT * FROM assistant_email_requests");
			assert.equal(queued.status, "queued");
			await kite.advance(10 * MINUTE);
			assert.equal(kite.state.sent.length, 1);

			// The restored backup was made while the request still waited; its message is gone since the answer.
			const columns = Object.keys(queued);
			kite.database.db.exec("DELETE FROM assistant_email_requests");
			kite.database.db
				.prepare(
					`INSERT INTO assistant_email_requests (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
				)
				.run(...Object.values(queued));
			await kite.advance(24 * HOUR);
			const ended = () => kite.all("SELECT status, reason FROM assistant_email_requests")[0];
			for (let tries = 0; ended().status === "queued" && tries < 24; tries++) await kite.advance(10 * MINUTE);
			assert.deepEqual(ended(), { status: "failed", reason: "raw_missing_no_reply" });
			assert.equal(kite.state.sent.length, 1, "one answer, and nothing that contradicts it");

			// It sent nothing, so it does not use up the one "could not answer" reply of the hour.
			await receive(kite, { to: "assistant@example.com", from: "owner@example.com", id: "two" });
			await kite.consume(kite.take(kite.waiting[0]));
			kite.state.objects.clear();
			await kite.advance(10 * MINUTE);
			assert.equal(kite.state.sent.length, 2);
			assert.match(kite.state.sent[1].text, /no longer stored/);
		});
	}
});

test("a request to the assistant that a restore brings back during an outage gets no reply either", async (t) => {
	const kite = await outageFixture(t);
	await receive(kite, { to: "assistant@example.com", from: "owner@example.com" });
	await kite.consume(kite.take(kite.waiting[0]));
	kite.waiting.length = 0;
	const old = Math.floor((Date.now() - 26 * HOUR) / 1000);
	kite.database.db.prepare("UPDATE assistant_email_requests SET created_at = ?").run(old);
	kite.setOutage("blocked");
	await kite.advance(HOUR);
	const [ended] = kite.all("SELECT status, reason FROM assistant_email_requests");
	assert.deepEqual({ ...ended }, { status: "failed", reason: "storage_unreachable_no_reply" });
	assert.equal(kite.state.sent.length, 0);
});

/** What a healthy store can answer for one object for ever. `both` it answers to every kind of request for it. */
const REFUSALS = [
	["archived", { status: 403, code: "InvalidObjectState", only: "GET" }],
	["key disabled", { status: 400, code: "KMS.DisabledException" }],
	["damaged", { status: 500, code: "InternalError" }],
	["connection always lost", "network"],
];

for (const [name, refusal] of REFUSALS) {
	test(`one object the store refuses for good does not stop the attachment jobs (${name})`, async (t) => {
		const kite = await outageFixture(t, { runtime: "cloudflare" });
		const mails = [];
		for (const id of ["one", "two", "three"]) {
			await receive(kite, { id });
			await kite.consume(kite.take(kite.waiting[0]));
		}
		for (const mail of kite.all("SELECT id, raw_r2_key AS rawKey FROM messages ORDER BY id")) mails.push(mail);
		const refusedCopy = addAttachment(kite, mails[0].id, "copy-0", "4000");
		addAttachment(kite, mails[1].id, "copy-1", "4000");
		addAttachment(kite, mails[2].id, "copy-2", "4000");
		const run = async (direction) => {
			assert.equal((await app.startAttachmentJob(kite.env, { id: "owner" }, { direction })).ok, true);
			await kite.advance(20 * MINUTE);
			const { status, converted, failed } = (await app.getAttachmentJobStatus(kite.env)).job;
			return { status, converted, failed };
		};
		kite.objects.refuse(refusedCopy, refusal);
		assert.deepEqual(await run("reclaim"), { status: "completed", converted: 2, failed: 1 });
		assert.ok(kite.objects.has(refusedCopy), "nothing is deleted for it");

		kite.state.refused.clear();
		kite.objects.refuse(mails[0].rawKey, refusal);
		// Five files are served from their message now; the one in the first message cannot be read.
		assert.deepEqual(await run("materialize"), { status: "completed", converted: 4, failed: 1 });

		const checked = await app.verifyAttachmentObjects(kite.env);
		assert.deepEqual(checked.missing, []);
		const file = await answerOf(await kite.get(app.originalRoute, { messageId: mails[0].id }));
		assert.equal(file.status, 500, "trying again is no use");
		assert.match(file.text, /does not hand over this file/);
		assert.doesNotMatch(file.text, /secret detail/);
	});

	test(`one body the store refuses for good goes into the export as text, marked and counted (${name})`, async (t) => {
		const kite = await outageFixture(t, { runtime: "cloudflare" });
		const keys = Array.from({ length: 12 }, (_, index) => addImported(kite, `imported-${index}`));
		kite.objects.refuse(keys[2], refusal);
		kite.objects.remove(keys[7]);
		const answer = await answerOf(await kite.get(app.exportRoute, {}, "?mailboxId=mbx"));
		assert.equal(answer.status, 200, answer.text);
		assert.equal(answer.text.match(/^From /gm).length, 12);
		assert.equal(answer.text.match(/^X-Kite-Body: text only, .* could not be read from storage/gm).length, 1);
		assert.equal(answer.text.match(/^X-Kite-Body: text only, .* is no longer stored/gm).length, 1);
		assert.equal(answer.headers.get("x-kite-unreadable"), "1");
		assert.equal(answer.headers.get("x-kite-text-only"), "1");
	});
}

test("a connection lost once is read again, not taken for a refusal", async (t) => {
	const kite = await outageFixture(t, { runtime: "cloudflare" });
	const key = addImported(kite, "imported");
	kite.objects.refuse(key, "network");
	const remaining = kite.state.refused.get.bind(kite.state.refused);
	t.mock.method(kite.state.refused, "get", (path) => {
		const refusal = remaining(path);
		if (refusal) kite.state.refused.delete(path);
		return refusal;
	});
	const answer = await answerOf(await kite.get(app.exportRoute, {}, "?mailboxId=mbx"));
	assert.equal(answer.status, 200);
	assert.equal(answer.headers.get("x-kite-unreadable"), null);
	assert.match(answer.text, /<p>A long letter/);
});

/** A connected account whose recheck of the senders is running, with four messages whose raws are under `prefix`. */
function addRecheck(kite, prefix) {
	const { db } = kite.database;
	const now = Math.floor(Date.now() / 1000);
	db.prepare(
		`INSERT INTO external_accounts (id, user_id, mailbox_id, label, address, preset, imap_host, imap_port, imap_security, username, sync_enabled, trust_auth_results, created_at, updated_at)
		 VALUES ('acc', 'owner', 'mbx', 'Mine', 'me@gmail.com', 'gmail', 'imap.gmail.com', 993, 'tls', 'me@gmail.com', 0, 1, 1, 1)`,
	).run();
	for (let index = 0; index < 4; index++) {
		const key = `${prefix}/${index}.eml`;
		if (prefix === "imports") kite.objects.put(key, "Subject: Hi\r\n\r\nHello");
		db.prepare(
			`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, raw_r2_key, external_account_id, created_at)
			 VALUES (?, 'owner', 'mbx', 'inbound', 'jan@example.net', 'me@gmail.com', 'Hi', 'received', ?, 'acc', ?)`,
		).run(`synced-${index}`, key, now - 100 + index);
	}
	db.prepare(
		"INSERT INTO external_account_auth_rechecks (account_id, status, since_at, started_at, updated_at) VALUES ('acc', 'running', 1, 1, 1)",
	).run();
}

test("the sender recheck passes a message whose raw is refused, and ends", async (t) => {
	const kite = await outageFixture(t, { runtime: "cloudflare" });
	addRecheck(kite, "imports");
	kite.objects.refuse("imports/1.eml");
	await kite.advance(HOUR);
	const [recheck] = kite.all("SELECT status, scanned FROM external_account_auth_rechecks");
	assert.deepEqual({ ...recheck }, { status: "done", scanned: 4 });
});

test("the sender recheck waits while the default store, which holds synced mail, does not answer", async (t) => {
	const kite = await outageFixture(t, { runtime: "cloudflare" });
	addRecheck(kite, "external/acc/1");
	for (let index = 0; index < 4; index++)
		await kite.raw.BUCKET.put(`external/acc/1/${index}.eml`, "Subject: Hi\r\n\r\nHello");
	const lost = async () => {
		throw new Error("Network connection lost.");
	};
	const mocks = ["get", "head"].map((name) => t.mock.method(kite.raw.BUCKET, name, lost));
	const state = () => ({ ...kite.all("SELECT status, scanned FROM external_account_auth_rechecks")[0] });
	await kite.advance(HOUR);
	assert.deepEqual(state(), { status: "running", scanned: 0 });
	for (const mock of mocks) mock.mock.restore();
	await kite.advance(2 * HOUR);
	assert.deepEqual(state(), { status: "done", scanned: 4 });
});

test("a read that works asks the store once, and one that fails three times at most", async (t) => {
	const kite = await outageFixture(t, { runtime: "cloudflare" });
	await receive(kite);
	await kite.consume(kite.take(kite.waiting[0]));
	const [mail] = kite.all("SELECT id, raw_r2_key AS key FROM messages");
	const ask = async () => {
		kite.state.storeRequests = 0;
		const { status } = await answerOf(await kite.get(app.originalRoute, { messageId: mail.id }));
		return [status, kite.state.storeRequests];
	};
	assert.deepEqual(await ask(), [200, 1]);
	kite.objects.refuse(mail.key);
	assert.deepEqual(await ask(), [500, 1], "archived says it all");
	kite.objects.refuse(mail.key, { status: 500, code: "InternalError" });
	assert.equal((await ask())[0], 500);
	kite.objects.refuse(mail.key, { status: 403, code: "AccessDenied" });
	assert.deepEqual(await ask(), [500, 3]);
	kite.objects.refuse(mail.key, { status: 503, code: "SlowDown" });
	assert.equal((await ask())[0], 503, "a store that wants fewer requests gets no further question");
});

test("a waiting mail with a file the store refuses for good fails at once and says why", async (t) => {
	const kite = await outageFixture(t, { runtime: "cloudflare" });
	const send = await waitingSend(kite);
	const [{ key }] = kite.all("SELECT r2_key AS key FROM message_attachments");
	kite.objects.refuse(key);
	await kite.advance(10 * MINUTE);
	assert.equal(send.message(), "failed");
	assert.match(send.job().error, /does not hand over this file/);
	assert.equal(kite.state.sent.length, 0);
});

test("mail delivered again is stored while its earlier copy is refused", async (t) => {
	const kite = await outageFixture(t, { runtime: "cloudflare" });
	await receive(kite);
	await kite.consume(kite.take(kite.waiting[0]));
	const [{ key }] = kite.all("SELECT raw_r2_key AS key FROM messages");
	// Archived: a lookup still works, so only the check of what was stored before fingerprints reads it.
	kite.state.objects.get(`/mail/${key}`).metadata = kite.state.objects
		.get(`/mail/${key}`)
		.metadata.filter(([name]) => !/fingerprint/.test(name));
	kite.objects.refuse(key, { status: 403, code: "InvalidObjectState", only: "GET" });
	await receive(kite);
	await kite.advance(MINUTE);
	assert.equal(kite.all("SELECT id FROM messages").length, 2);
});

for (const runtime of ["node", "cloudflare"]) {
	test(`files on a store that never comes back can still be deleted, and then the store (${runtime})`, async (t) => {
		const kite = await outageFixture(t, { runtime });
		const { db } = kite.database;
		const trashed = Math.floor((Date.now() - DAY) / 1000);
		const chosen = addDriveItem(kite, "drv-chosen", { trashedAt: trashed });
		addDriveItem(kite, "drv-later", { trashedAt: trashed });
		addDriveItem(kite, "drv-upload");
		db.prepare(
			"UPDATE drive_items SET status = 'uploading', upload_id = 'up', upload_expires_at = ? WHERE id = 'drv-upload'",
		).run(trashed);
		db.exec("DELETE FROM storage_routes");
		kite.setOutage("blocked");
		const ids = () => kite.all("SELECT id FROM drive_items ORDER BY id").map(({ id }) => id);
		const noted = () =>
			kite
				.all(
					"SELECT actor_user_id AS actor, metadata FROM audit_logs WHERE action = 'drive.files_left_in_storage' ORDER BY rowid",
				)
				.map(({ actor, metadata }) => ({ actor, ...JSON.parse(metadata) }));
		const listed = async (route, search = "") => (await kite.get(route, {}, search)).json();
		const removeStore = () => app.deleteStore(kite.env, { id: "owner" }, "sto_mail");

		const body = { action: "delete", ids: ["drv-chosen"] };
		const refused = await kite.post(app.driveBulkRoute, body);
		assert.equal(refused.status, 503);
		assert.equal(refused.body.code, "FILES_NOT_DELETED");
		assert.deepEqual(noted(), []);
		assert.equal((await kite.post(app.driveBulkRoute, { ...body, leaveFiles: true })).status, 200);
		assert.deepEqual(ids(), ["drv-later", "drv-upload"]);
		assert.deepEqual(noted(), [{ actor: "owner", storeId: "sto_mail", files: 1, objects: [chosen] }]);

		await app.purgeDrive(kite.env);
		assert.deepEqual(ids(), ["drv-later", "drv-upload"], "it waits for a while");
		assert.match((await removeStore()).error, /2 Drive files are still on this store/);
		await app.purgeDrive(kite.env, new Date(Date.now() + 15 * DAY));
		assert.deepEqual(ids(), ["drv-later"], "the upload was due first");
		await app.purgeDrive(kite.env, new Date(Date.now() + 45 * DAY));
		assert.deepEqual(ids(), []);
		assert.deepEqual(
			noted().map(({ actor, objects }) => [actor, ...objects]),
			[
				["owner", "drive/drv-chosen"],
				[null, "drive/drv-upload"],
				[null, "drive/drv-later"],
			],
		);
		assert.deepEqual(noted()[1].uploads, [{ object: "drive/drv-upload", uploadId: "up" }], "to find its parts by");
		for (const search of ["", "?action=drive.files_left_in_storage"]) {
			const { auditLogs } = await listed(app.auditLogsRoute, search);
			const left = auditLogs.filter(({ action }) => action === "drive.files_left_in_storage");
			assert.deepEqual(left.map(({ metadata }) => JSON.parse(metadata).objects[0]).sort(), [
				"drive/drv-chosen",
				"drive/drv-later",
				"drive/drv-upload",
			]);
		}
		const activities = (await listed(app.activityRoute)).activities.filter(
			({ label }) => label === "Files left behind",
		);
		assert.deepEqual(activities.map(({ actorEmail }) => actorEmail).sort(), [
			"Daily clean-up",
			"Daily clean-up",
			"owner@example.com",
		]);
		assert.match(activities[0].summary, /1 file may still be in the storage \(sto_mail\)/);
		assert.equal((await removeStore()).ok, true);
	});
}

test("one Drive file the store refuses to delete does not keep the others", async (t) => {
	const kite = await outageFixture(t, { runtime: "cloudflare" });
	const long = Math.floor((Date.now() - 31 * DAY) / 1000);
	const keys = ["drv-a", "drv-b", "drv-c"].map((id) => addDriveItem(kite, id, { trashedAt: long }));
	kite.objects.refuse(keys[1], { status: 403, code: "AccessDenied", only: "DELETE" });
	await app.purgeDrive(kite.env);
	assert.deepEqual(
		kite.all("SELECT id FROM drive_items").map(({ id }) => id),
		["drv-b"],
	);
	assert.ok(!kite.objects.has(keys[2]));
});

test("a delete the store stops halfway removes what it did delete, and the same request finishes it", async (t) => {
	const kite = await outageFixture(t, { runtime: "cloudflare" });
	const trashedAt = Math.floor((Date.now() - DAY) / 1000);
	const ids = ["drv-a", "drv-b", "drv-c"];
	const keys = ids.map((id) => addDriveItem(kite, id, { trashedAt }));
	addDriveItem(kite, "drv-folder", { folder: true, trashedAt });
	addDriveItem(kite, "drv-inside", { parentId: "drv-folder" });
	const items = () => kite.all("SELECT id FROM drive_items ORDER BY id").map(({ id }) => id);
	kite.objects.refuse(keys[1], { status: 403, code: "AccessDenied", only: "DELETE" });
	const body = { action: "delete", ids: [...ids, "drv-folder"] };
	const refused = await kite.post(app.driveBulkRoute, body);
	assert.equal(refused.status, 503);
	assert.match(refused.body.error, /did not delete 1 file\. Try/);
	assert.deepEqual(items(), ["drv-b", "drv-folder"], "nothing is listed that is gone from the storage");
	assert.equal((await kite.post(app.driveBulkRoute, { ...body, leaveFiles: true })).status, 200);
	assert.deepEqual(items(), []);
	assert.equal((await kite.post(app.driveBulkRoute, body)).status, 404);
});

test("with one file out of reach nothing is deleted, and the answer says so", async (t) => {
	const kite = await outageFixture(t);
	const trashedAt = Math.floor((Date.now() - DAY) / 1000);
	addDriveItem(kite, "drv-away", { trashedAt });
	addDriveItem(kite, "drv-here", { trashedAt });
	await kite.raw.BUCKET.put("drive/drv-here", "drive file");
	kite.database.db.exec("UPDATE drive_items SET store_id = 'default' WHERE id = 'drv-here'");
	kite.setOutage("blocked");
	const refused = await kite.post(app.driveBulkRoute, { action: "delete", ids: ["drv-away", "drv-here"] });
	assert.equal(
		refused.body.error,
		"The file storage did not delete 1 file, so nothing was deleted from Drive. Try again in a moment.",
	);
	assert.equal(kite.all("SELECT id FROM drive_items").length, 2);
	assert.ok(await kite.raw.BUCKET.head("drive/drv-here"));
});

test("a store that goes away halfway a delete keeps no row of a file it confirmed", async (t) => {
	const kite = await outageFixture(t);
	const trashedAt = Math.floor((Date.now() - DAY) / 1000);
	const ids = Array.from({ length: 25 }, (_, index) => `drv-${String(index).padStart(2, "0")}`);
	const keys = ids.map((id) => addDriveItem(kite, id, { trashedAt }));
	kite.state.outageFrom = `/mail/${keys[20]}`;
	const refused = await kite.post(app.driveBulkRoute, { action: "delete", ids });
	assert.match(refused.body.error, /did not delete \d+ files?\. Try/);
	const rows = kite.all("SELECT object_key AS key FROM drive_items").map(({ key }) => key);
	assert.deepEqual(
		rows.sort(),
		keys.filter((key) => kite.objects.has(key)),
	);
	assert.ok(rows.length > 0 && rows.length < keys.length);
});

test("Activity names a file that stayed behind only when its row is gone", async (t) => {
	const kite = await outageFixture(t);
	addDriveItem(kite, "drv-away", { trashedAt: Math.floor((Date.now() - DAY) / 1000) });
	kite.setOutage("blocked");
	const batch = t.mock.method(kite.database, "batch", async () => {
		throw new Error("D1_ERROR: secret detail");
	});
	const body = { action: "delete", ids: ["drv-away"], leaveFiles: true };
	await kite.post(app.driveBulkRoute, body).catch(() => undefined);
	const notes = () => kite.all("SELECT id FROM audit_logs WHERE action = 'drive.files_left_in_storage'").length;
	assert.deepEqual([kite.all("SELECT id FROM drive_items").length, notes()], [1, 0]);
	batch.mock.restore();
	assert.equal((await kite.post(app.driveBulkRoute, body)).status, 200);
	assert.deepEqual([kite.all("SELECT id FROM drive_items").length, notes()], [0, 1]);
});

test("deleting forever passes over what someone else owns, as it does over what is gone", async (t) => {
	const kite = await outageFixture(t, { runtime: "cloudflare" });
	const trashedAt = Math.floor((Date.now() - DAY) / 1000);
	for (const id of ["drv-mine", "drv-theirs"]) addDriveItem(kite, id, { trashedAt });
	kite.database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('other', 'other@example.com', 'hash', 'Other', 'user', 1);
		UPDATE drive_items SET owner_id = 'other' WHERE id = 'drv-theirs';
	`);
	const remove = (ids) => kite.post(app.driveBulkRoute, { action: "delete", ids, leaveFiles: true });
	assert.equal((await remove(["drv-theirs"])).status, 404);
	assert.deepEqual(await remove(["drv-mine", "drv-theirs"]), { status: 200, body: { count: 1 } });
	assert.deepEqual(
		kite.all("SELECT id FROM drive_items").map(({ id }) => id),
		["drv-theirs"],
	);
});

test("a mail is still read automatically when its storage goes away after delivery", async (t) => {
	const kite = await outageFixture(t);
	kite.database.db.exec(
		"INSERT INTO mailbox_agent_settings (mailbox_id, autonomy, updated_at) VALUES ('mbx', 'suggest', 1)",
	);
	await receive(kite);
	await kite.consume(kite.take(kite.waiting[0]));
	assert.equal(kite.all("SELECT kind FROM agent_jobs WHERE kind = 'triage'").length, 1);
	kite.database.db.exec(
		`UPDATE messages SET spam_verdict = 'suspicious', spam_signals = '[{"id":"dmarc_failed","score":3},{"id":"url_malicious","score":5}]'`,
	);
	kite.setOutage("blocked");
	await kite.advance(10 * MINUTE);
	assert.equal(kite.all("SELECT kind FROM agent_suggestions WHERE kind = 'phishing'").length, 1);
});

/** Answers `answers` one request after the other, then nothing special. */
const inTurn =
	(...answers) =>
	() =>
		answers.shift();

test("a store that goes away between the two reads of a file is an outage, not a refusal", async (t) => {
	const kite = await outageFixture(t, { runtime: "cloudflare" });
	const key = addImported(kite, "imported");
	const ask = async () => (await answerOf(await kite.get(app.exportRoute, {}, "?mailboxId=mbx"))).status;
	kite.objects.refuse(key, inTurn("network", { status: 503, code: "SlowDown" }));
	assert.equal(await ask(), 503);
	kite.state.refused.set(`/mail/${key}.kite-check`, inTurn(undefined, "network"));
	kite.objects.refuse(key, inTurn("network", "network"));
	assert.equal(await ask(), 503);
	kite.state.refused.clear();
	assert.equal(await ask(), 200);
});

test("a copy that is refused does not hide that another store, which may have the file, is away", async (t) => {
	const kite = await outageFixture(t, { runtime: "cloudflare" });
	const key = addImported(kite, "imported");
	kite.objects.refuse(key);
	const lost = async () => {
		throw new Error("Network connection lost.");
	};
	const mocks = ["get", "head"].map((name) => t.mock.method(kite.raw.BUCKET, name, lost));
	const ask = async () => (await answerOf(await kite.get(app.exportRoute, {}, "?mailboxId=mbx"))).status;
	assert.equal(await ask(), 503);
	for (const mock of mocks) mock.mock.restore();
	assert.equal(await ask(), 200);
});

test("a Drive file refused where its row says is still read from where a cold move left it", async (t) => {
	const kite = await outageFixture(t, { runtime: "cloudflare" });
	const key = addDriveItem(kite, "drv-moved");
	kite.objects.refuse(key);
	const link = await addPublicLink(kite, "drv-moved");
	const ask = async () => answerOf(await kite.get(app.publicDriveRoute, { token: link }));
	assert.equal((await ask()).status, 500);
	await kite.raw.BUCKET.put(key, "drive file");
	kite.database.db
		.prepare(
			"INSERT INTO object_locations (key, object_class, store_id, size, moved_at) VALUES (?, 'drive', 'default', 10, 1)",
		)
		.run(key);
	const answer = await ask();
	assert.deepEqual([answer.status, answer.text], [200, "drive file"]);
});

test("the purge counts an item once, and a changed quota does not make an upload wait longer", async (t) => {
	const kite = await outageFixture(t, { runtime: "cloudflare" });
	const ago = (days) => Math.floor((Date.now() - days * DAY) / 1000);
	addDriveItem(kite, "drv-folder", { folder: true, trashedAt: ago(31) });
	addDriveItem(kite, "drv-inside", { parentId: "drv-folder", trashedAt: ago(45) });
	assert.equal((await app.purgeDrive(kite.env)).trashed, 2);
	addDriveItem(kite, "drv-upload");
	kite.database.db.exec(
		`UPDATE drive_items SET status = 'uploading', upload_id = 'up', upload_expires_at = ${ago(15)} WHERE id = 'drv-upload'`,
	);
	kite.database.db.exec(`UPDATE drive_settings SET updated_at = ${ago(1)}`);
	kite.setOutage("network");
	assert.equal((await app.purgeDrive(kite.env)).uploads, 1);
});
