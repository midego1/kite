import assert from "node:assert/strict";
import test from "node:test";
import bcrypt from "bcryptjs";
import { app, DAY, HOUR, MINUTE, outageFixture, receive } from "./support/storage-outage.mjs";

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
		addDriveItem(kite, "drv-folder", { folder: true, trashedAt: 1 });
		const inside = addDriveItem(kite, "drv-inside", { parentId: "drv-folder" });
		const old = addDriveItem(kite, "drv-old", { trashedAt: 1 });
		const chosen = addDriveItem(kite, "drv-chosen", { trashedAt: 1 });
		const items = () => kite.all("SELECT id FROM drive_items ORDER BY id").map(({ id }) => id);
		const before = items();
		const removeChosen = () => kite.post(app.driveBulkRoute, { action: "delete", ids: ["drv-chosen"] });
		const save = () => kite.post(app.driveSaveRoute, {}, { id: "att-own" });

		kite.setOutage(outage);
		// Only a store that is blocked, or whose settings are unknown, hides an object; a refused delete says so itself.
		const refused = await removeChosen();
		assert.equal(refused.status, 503, JSON.stringify(refused.body));
		assert.match(refused.body.error, OUT_OF_REACH);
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
		assert.deepEqual(await app.verifyAttachmentObjects(env), { checked: 1, missing: [], unreachable: 0 });
		objects.remove(lone);
		const gone = [{ key: lone, messageIds: [mail.id] }];
		assert.deepEqual(await app.verifyAttachmentObjects(env), { checked: 1, missing: gone, unreachable: 0 });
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
	kite.state.failingPath = `/mail/${addAttachment(kite, kite.mail.id, "att-later")}`;
	assert.equal((await app.startAttachmentJob(kite.env, { id: "owner" }, { direction: "reclaim" })).ok, true);
	const counts = async () => {
		const { status, done, converted, unmatched, failed } = (await app.getAttachmentJobStatus(kite.env)).job;
		return { status, done, converted, unmatched, failed };
	};
	await kite.advance(MINUTE);
	assert.deepEqual(await counts(), { status: "running", done: 1, converted: 1, unmatched: 0, failed: 0 });
	kite.state.failingPath = null;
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
