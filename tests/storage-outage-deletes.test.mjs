import assert from "node:assert/strict";
import test from "node:test";
import bcrypt from "bcryptjs";
import { app, DAY, HOUR, MINUTE, outageFixture } from "./support/storage-outage.mjs";

/**
 * Mail that is deleted for good while its store does not answer: it is gone from Kite at once, and its files are
 * deleted once the store answers again, unless a row came to use them in between. It ends somewhere: after 14 days, or
 * when the store is removed, Activity names the files.
 */
const RUNTIMES = ["node", "cloudflare"];
const API_KEY = "epk_invented_key_for_delete_tests";
const FILES_LEFT = "email.files_left_in_storage";

/** A mail with every kind of file: its source, a long body and an attachment. */
function addMail({ database, objects }, id, { status = "trash", mailbox = "mbx", attachment } = {}) {
	const raw = `imports/${id}.eml`;
	const body = `bodies/${id}.html`;
	const own = attachment ?? `attachments/${id}/att-${id}`;
	for (const key of [raw, body, own]) objects.put(key, `content of ${key}`);
	database.db
		.prepare(
			`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, text_body, html_body_key, body_size, raw_r2_key, created_at)
			 VALUES (?, 'owner', ?, 'inbound', 'jan@example.net', 'owner@example.com', 'Letter', ?, 'Text', ?, 20, ?, 1)`,
		)
		.run(id, mailbox, status, body, raw);
	addAttachmentRow({ database }, id, `att-${id}`, own);
	return [raw, body, own];
}

function addAttachmentRow({ database }, messageId, id, key) {
	database.db
		.prepare(
			`INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, created_at)
			 VALUES (?, ?, 'a.txt', 'text/plain', 10, ?, 1)`,
		)
		.run(id, messageId, key);
}

async function jmap(kite, calls) {
	kite.database.db
		.prepare(
			`INSERT OR IGNORE INTO api_keys (id, user_id, name, prefix, key_hash, scopes, created_at) VALUES ('key', 'owner', 'Key', ?, ?, '["jmap"]', 1)`,
		)
		.run(API_KEY.slice(0, 12), bcrypt.hashSync(API_KEY, 4));
	const response = await app.handleJmapRequest(
		new Request("https://kite.test/jmap/api", {
			method: "POST",
			headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
				methodCalls: calls,
			}),
		}),
		kite.env,
	);
	return (await response.json()).methodResponses;
}

/** Every way mail is deleted for good, with what a person gets back. */
const WAYS = {
	"one mail": async (kite) => {
		const answer = await kite.post(app.bulkRoute, { action: "delete", messageIds: ["m1"] });
		assert.equal(answer.status, 200, JSON.stringify(answer.body));
	},
	"Empty trash": async (kite) => {
		const answer = await kite.post(app.emptyRoute, { mailboxId: "mbx", folder: "trash" });
		assert.deepEqual(answer.body, { ok: true, deleted: 1, remaining: 0 });
	},
	"the retention purge": async (kite) => {
		kite.database.db.exec("UPDATE users SET trash_retention_days = 30; UPDATE messages SET trashed_at = 1");
		assert.equal(await app.runTrashRetention(kite.env), 1);
	},
	"a mailbox": async (kite) => {
		const result = await app.deleteMailboxWithContents(kite.env, "mbx");
		assert.deepEqual(result, { completed: true, deletedMessages: 1 });
	},
	"JMAP destroy": async (kite) => {
		const [[name, result]] = await jmap(kite, [["Email/set", { accountId: "owner", destroy: ["m1"] }, "a"]]);
		assert.equal(name, "Email/set", JSON.stringify(result));
		assert.deepEqual(result.destroyed, ["m1"]);
	},
	"an import undone, a draft": (kite) =>
		app.deleteMessageWithObjects(kite.env, app.getDb(kite.env), "m1", "imports/m1.eml"),
};

const present = (kite, keys) => keys.filter((key) => kite.objects.has(key));
const left = (kite) =>
	kite.all("SELECT metadata FROM audit_logs WHERE action = ?", FILES_LEFT).map(({ metadata }) => JSON.parse(metadata));
/** Only what deletes files; the other queue messages of a mail do not matter here. */
const waitingDeletes = (kite) => kite.waiting.filter(({ body }) => body.kind === "mail.delete_objects");

for (const runtime of RUNTIMES)
	for (const outage of ["blocked", "network", "config"])
		for (const [way, remove] of Object.entries(WAYS))
			test(`${way}: files go once the store answers again (${runtime}, ${outage})`, async (t) => {
				const kite = await outageFixture(t, { runtime });
				const keys = addMail(kite, "m1");
				kite.setOutage(outage);
				await remove(kite);
				assert.deepEqual(kite.all("SELECT id FROM messages"), [], "the mail is gone at once");
				// With unreadable settings the router asks the default store alone, so these are still there too.
				assert.deepEqual(present(kite, keys), keys);
				await kite.advance(8 * HOUR);
				assert.deepEqual(present(kite, keys), keys);
				kite.setOutage(null);
				await kite.advance(2 * HOUR);
				assert.deepEqual(present(kite, keys), []);
				assert.deepEqual(waitingDeletes(kite), []);
				assert.deepEqual(left(kite), []);
			});

const REFUSALS = [
	["500", { status: 500, code: "InternalError" }],
	["502", { status: 502, code: "BadGateway" }],
	["503", { status: 503, code: "SlowDown" }],
	["504", { status: 504, code: "GatewayTimeout" }],
	["403", { status: 403, code: "AccessDenied" }],
	["429", { status: 429, code: "TooManyRequests" }],
	["connection lost", "network"],
	["key disabled", { status: 400, code: "KMS.DisabledException" }],
	["archived", { status: 403, code: "InvalidObjectState" }],
];

for (const runtime of RUNTIMES)
	for (const [name, refusal] of REFUSALS)
		for (const [what, fails] of [
			["deletes", (method) => method === "DELETE"],
			["everything", () => true],
		])
			test(`${what} fail for 20 minutes: files go afterwards (${runtime}, ${name})`, async (t) => {
				const kite = await outageFixture(t, { runtime });
				const keys = addMail(kite, "m1");
				kite.state.fault = (method) => (fails(method) ? refusal : null);
				await WAYS["Empty trash"](kite);
				await kite.advance(20 * MINUTE);
				assert.deepEqual(present(kite, keys), keys);
				kite.state.fault = null;
				await kite.advance(HOUR);
				assert.deepEqual(present(kite, keys), []);
				assert.deepEqual(waitingDeletes(kite), []);
				assert.deepEqual(left(kite), []);
			});

test("requests that fail by chance leave nothing behind", async (t) => {
	const kite = await outageFixture(t);
	let seed = 7;
	const chance = () => (seed = (seed * 1664525 + 1013904223) % 2 ** 32) / 2 ** 32;
	const keys = Array.from({ length: 30 }, (_, index) => addMail(kite, `r${index}`)).flat();
	kite.state.fault = () => (chance() < 0.5 ? REFUSALS[Math.floor(chance() * REFUSALS.length)][1] : null);
	await kite.post(app.emptyRoute, { mailboxId: "mbx", folder: "trash" });
	await kite.advance(DAY);
	assert.deepEqual(present(kite, keys), []);
	assert.deepEqual(waitingDeletes(kite), []);
});

test("one object the store refuses to delete does not keep the others, and is named after 14 days", async (t) => {
	const kite = await outageFixture(t);
	const keys = addMail(kite, "m1");
	kite.objects.refuse(keys[1], { status: 403, code: "AccessDenied", only: "DELETE" });
	await WAYS["Empty trash"](kite);
	await kite.advance(10 * MINUTE);
	assert.deepEqual(present(kite, keys), [keys[1]]);
	await kite.advance(13 * DAY, { cronEvery: DAY });
	assert.equal(waitingDeletes(kite).length, 1);
	await kite.advance(2 * DAY, { cronEvery: DAY });
	assert.deepEqual(waitingDeletes(kite), []);
	assert.deepEqual(left(kite), [{ storeId: "sto_mail", files: 1, objects: [keys[1]] }]);
	const { activities } = await (await kite.get(app.activityRoute)).json();
	const shown = activities.find(({ label }) => label === "Files left behind");
	assert.equal(shown.summary, "Mail deleted for good; 1 file may still be in the storage (sto_mail)");
	const { auditLogs } = await (await kite.get(app.auditLogsRoute, {}, `?action=${FILES_LEFT}`)).json();
	assert.equal(auditLogs.length, 1);
});

for (const runtime of RUNTIMES) {
	test(`a store that never comes back: it ends after 14 days and says which files (${runtime})`, async (t) => {
		const kite = await outageFixture(t, { runtime });
		const keys = addMail(kite, "m1");
		kite.setOutage("blocked");
		await WAYS["Empty trash"](kite);
		const asked = kite.state.storeRequests;
		await kite.advance(15 * DAY, { cronEvery: DAY });
		assert.equal(kite.state.storeRequests, asked, "a store that is out of reach is not asked");
		assert.deepEqual(waitingDeletes(kite), []);
		const [row, ...more] = left(kite);
		assert.deepEqual(more, []);
		assert.deepEqual([row.storeId, row.files, row.objects.sort()], ["sto_mail", 3, [...keys].sort()]);
	});

	test(`a store that is removed from Kite ends it at the next try (${runtime})`, async (t) => {
		const kite = await outageFixture(t, { runtime });
		addMail(kite, "m1");
		kite.setOutage("blocked");
		await WAYS["Empty trash"](kite);
		kite.database.db.exec("DELETE FROM storage_routes; DELETE FROM storage_stores");
		app.clearStorageConfigCache();
		await kite.advance(10 * MINUTE);
		assert.deepEqual(waitingDeletes(kite), []);
		assert.equal(left(kite)[0].files, 3);
	});

	test(`files stay on the store they were on when the route moves on, and go from there (${runtime})`, async (t) => {
		const kite = await outageFixture(t, { runtime });
		const keys = addMail(kite, "m1");
		kite.setOutage("blocked");
		await WAYS["Empty trash"](kite);
		kite.database.db.exec("DELETE FROM storage_routes");
		kite.setOutage(null);
		await kite.advance(10 * MINUTE);
		assert.deepEqual(present(kite, keys), []);
	});

	test(`a file another row uses is never deleted, also when that row came later (${runtime})`, async (t) => {
		const kite = await outageFixture(t, { runtime });
		const [raw, body, own] = addMail(kite, "m1");
		addMail(kite, "kept", { status: "received" });
		addAttachmentRow(kite, "kept", "att-shared", own);
		kite.setOutage("blocked");
		await WAYS["Empty trash"](kite);
		assert.ok(!waitingDeletes(kite)[0].body.keys.includes(own));
		// A restore brings the mail back while its files still wait to be deleted.
		addMail(kite, "m1", { attachment: own });
		kite.database.db.exec("DELETE FROM message_attachments WHERE id = 'att-shared'");
		kite.setOutage(null);
		await kite.advance(HOUR);
		assert.deepEqual(present(kite, [raw, body, own]), [raw, body, own]);
		assert.deepEqual(waitingDeletes(kite), []);
	});
}

test("a file that a waiting send names is not deleted", async (t) => {
	const kite = await outageFixture(t);
	const [, , own] = addMail(kite, "m1");
	kite.setOutage("network");
	await WAYS["Empty trash"](kite);
	kite.database.db
		.prepare(
			`INSERT INTO outbound_jobs (id, user_id, status, payload, created_at, updated_at) VALUES ('job', 'owner', 'queued', ?, ?, ?)`,
		)
		.run(JSON.stringify({ attachments: [{ r2Key: own }] }), Date.now() / 1000, Date.now() / 1000);
	kite.setOutage(null);
	await kite.advance(10 * MINUTE);
	assert.ok(kite.objects.has(own));
});

test("nothing is deleted while a restore has emptied the tables, or left them half filled", async (t) => {
	const kite = await outageFixture(t);
	const keys = addMail(kite, "m1");
	kite.setOutage("blocked");
	await WAYS["Empty trash"](kite);
	kite.setOutage(null);
	const job = (state) => kite.raw.BUCKET.put(app.RESTORE_JOB_KEY, JSON.stringify({ updatedAt: new Date(), ...state }));
	await job({ status: "restoring", needsRecovery: false });
	const deliver = async () => {
		const [message] = waitingDeletes(kite);
		t.mock.timers.setTime(message.at);
		await kite.consume(kite.take(message));
	};
	await deliver();
	await job({ status: "failed", needsRecovery: true });
	await deliver();
	assert.deepEqual(present(kite, keys), keys);
	addMail(kite, "m1");
	await job({ status: "completed", needsRecovery: false });
	await deliver();
	assert.deepEqual(present(kite, keys), keys, "the mail is back");
	assert.deepEqual(waitingDeletes(kite), []);
});

test("a cold copy on a store that is out of reach goes later, with its record", async (t) => {
	const kite = await outageFixture(t);
	const keys = addMail(kite, "m1");
	kite.database.db.exec("DELETE FROM storage_routes");
	for (const key of keys)
		kite.database.db
			.prepare(
				"INSERT INTO object_locations (key, object_class, store_id, size, moved_at) VALUES (?, 'mail', 'sto_mail', 10, 1)",
			)
			.run(key);
	kite.setOutage("blocked");
	await WAYS["Empty trash"](kite);
	assert.equal(kite.all("SELECT key FROM object_locations").length, 3);
	kite.setOutage(null);
	await kite.advance(10 * MINUTE);
	assert.deepEqual(present(kite, keys), []);
	assert.deepEqual(kite.all("SELECT key FROM object_locations"), []);
});

test("without a queue the files are written down at once, and the delete still works", async (t) => {
	const kite = await outageFixture(t);
	const keys = addMail(kite, "m1");
	kite.setOutage("network");
	kite.state.queueDown = () => true;
	await WAYS["Empty trash"](kite);
	assert.deepEqual(left(kite)[0].objects.sort(), [...keys].sort());
});

test("a queue that is down later keeps the message, and otherwise the files are written down", async (t) => {
	const kite = await outageFixture(t);
	addMail(kite, "m1");
	kite.setOutage("network");
	await WAYS["Empty trash"](kite);
	kite.state.queueDown = () => true;
	await kite.advance(30 * MINUTE);
	assert.deepEqual(waitingDeletes(kite), []);
	assert.equal(left(kite).length, 1);
});

test("a very full folder fits in the queue, whatever the names of its files", async (t) => {
	const kite = await outageFixture(t);
	kite.setOutage("network");
	const keys = Array.from({ length: 250 }, (_, index) => `attachments/m/${index}-${"é".repeat(400)}`);
	await app.deleteObjectsOrLater(kite.env, keys);
	const messages = waitingDeletes(kite).map(({ body }) => body);
	assert.deepEqual(messages.flatMap((message) => message.keys).sort(), [...keys].sort());
	for (const message of messages) assert.ok(Buffer.byteLength(JSON.stringify(message)) < 120_000);
});

test("many waiting deletes do not each wait for a store that does not answer", async (t) => {
	const kite = await outageFixture(t);
	for (let index = 0; index < 40; index++) addMail(kite, `m${index}`);
	kite.state.fault = () => "network";
	for (let index = 0; index < 40; index++)
		await kite.post(app.bulkRoute, { action: "delete", messageIds: [`m${index}`] });
	assert.equal(waitingDeletes(kite).length, 40);
	const before = kite.state.storeRequests;
	t.mock.timers.setTime(waitingDeletes(kite)[0].at);
	for (const message of waitingDeletes(kite)) await kite.consume(kite.take(message));
	assert.ok(kite.state.storeRequests - before < 10, `${kite.state.storeRequests - before} requests`);
	assert.equal(waitingDeletes(kite).length, 40);
});
