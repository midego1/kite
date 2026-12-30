import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { connect } from "node:net";
import test from "node:test";
import { openD1, openSqlite } from "./support/backup-databases.mjs";
import { DAY, HOUR, lib, MINUTE } from "./support/backup-outage.mjs";
import { fixture, LIMIT, restoreHalfway, restoreUntil, spoil } from "./support/backup-server.mjs";

/**
 * Mail that comes in while the database is restored. A restore empties the tables and fills them again, call after call,
 * so there may be no mailbox for a mail that has one. On both databases Kite runs on.
 */
const mime = (id, to = "alex@example.com") =>
	new TextEncoder().encode(
		[
			"From: Sam <sam@outside.test>",
			`To: ${to}`,
			`Subject: Mail ${id}`,
			`Message-ID: <${id}@outside.test>`,
			"Date: Thu, 1 Oct 2026 02:00:00 +0000",
			"",
			`Hello from ${id}`,
			"",
		].join("\r\n"),
	).buffer;

/** A mail as the SMTP listener and the relay hand it over; what the sender is told in `refused`. */
async function arrive(kite, id, to = "alex@example.com") {
	const refused = [];
	const input = { from: "sam@outside.test", to, raw: mime(id, to), headers: { "message-id": `<${id}@outside.test>` } };
	const result = await lib.intakeIncomingMail(kite.env, input, { reject: (reason) => refused.push(reason) });
	return { refused, original: result.rawR2Key };
}
const stored = async (kite, id) =>
	(await kite.DB.prepare("SELECT * FROM messages WHERE provider_message_id LIKE ?").bind(`%${id}@outside.test%`).all())
		.results;
/** In the mailbox once, with its original. */
async function deliveredOnce(kite, id) {
	const rows = await stored(kite, id);
	assert.equal(rows.length, 1, `${rows.length} of ${id}`);
	assert.equal(rows[0].mailbox_id, "mailbox-a");
	assert.ok(await kite.files.get(rows[0].raw_r2_key));
	assert.deepEqual(kite.dropped, []);
	return rows[0];
}
const jobOf = async (kite) => (await lib.readRestoreJob(kite.env.BUCKET)).job;
const isMail = ({ body }) => body.kind !== "backup.restore" && ("rawR2Key" in body || /notice/.test(body.kind));
/** Everything of the restore, before any mail. */
const finishRestore = async (kite) => {
	for (;;) {
		const next = kite.queue.findIndex(({ body }) => body.kind === "backup.restore");
		if (next < 0) return;
		await kite.handle(kite.queue.splice(next, 1)[0].body);
	}
};
const nowSeconds = () => Math.floor(Date.now() / 1000);

for (const [runtime, open] of [
	["node", openSqlite],
	["D1", openD1],
]) {
	const small = (t) => fixture(t, open, { mails: 3 });

	test(`mail that arrives during a restore is delivered once after it (${runtime})`, LIMIT, async (t) => {
		for (const [when, there] of [
			["with no table back", async (kite) => !(await kite.DB.prepare("SELECT 1 FROM users").first())],
			["with the first tables back", null],
		])
			for (const fails of [false, true])
				await t.test(`${when}, ${fails ? "put back" : "completed"}`, async (t) => {
					const kite = await small(t);
					const id = await kite.backUp();
					await (there ? restoreUntil(kite, id, () => there(kite)) : restoreHalfway(kite, id));
					const cameIn = nowSeconds();
					const { refused, original } = await arrive(kite, "during");
					assert.deepEqual(refused, []);
					// Its first look finds the restore running.
					const at = kite.queue.findIndex(isMail);
					await kite.deliver(kite.queue.splice(at, 1)[0].body);
					assert.ok(await kite.files.get(original), "the original is gone");
					if (fails) await spoil(kite, id);
					await kite.work({ end: Date.now() + 2 * HOUR });
					assert.equal((await jobOf(kite)).status, fails ? "rolled_back" : "completed");
					const row = await deliveredOnce(kite, "during");
					assert.equal(row.created_at, cameIn, "its place in the list is when it came in");
				});
	});

	test(`mail waits as long as a restore stands half done (${runtime})`, LIMIT, async (t) => {
		const kite = await small(t);
		const id = await kite.backUp();
		await restoreHalfway(kite, id);
		const { safety } = await jobOf(kite);
		const good = await (await kite.files.get(safety.r2Key)).text();
		await kite.files.put(safety.r2Key, "x".repeat(good.length));
		await spoil(kite, id);
		await finishRestore(kite);
		assert.equal((await jobOf(kite)).needsRecovery, true);
		await kite.files.put(safety.r2Key, good);
		const { refused } = await arrive(kite, "days");
		assert.deepEqual(refused, []);
		// The sender's server tried twice, and each try has an original of its own.
		await arrive(kite, "days");
		// Past the six days for mail that fails, on the faster of the two.
		await kite.work({ most: 6000, end: Date.now() + (runtime === "node" ? 9 : 1) * DAY });
		assert.deepEqual(kite.dropped, []);
		assert.equal(kite.queue.filter(isMail).length, 2);
		assert.ok(await lib.startSafetyRecovery(kite.env, "owner"));
		await kite.work({ end: Date.now() + 2 * HOUR });
		await deliveredOnce(kite, "days");
	});

	test(`a delivery that a restore overtakes is not lost (${runtime})`, LIMIT, async (t) => {
		for (const [when, pattern] of [
			["before it finds the mailbox", /FROM [`"]?mailboxes\b/i],
			["when it is about to store the mail", /FROM [`"]?contacts\b/i],
		])
			await t.test(when, async (t) => {
				const kite = await small(t);
				const id = await kite.backUp();
				await arrive(kite, "overtaken");
				let overtaken = false;
				kite.on.read = async (sql) => {
					if (overtaken || !pattern.test(sql)) return;
					overtaken = true;
					await restoreHalfway(kite, id);
				};
				const at = kite.queue.findIndex(isMail);
				await kite.deliver(kite.queue.splice(at, 1)[0].body);
				kite.on.read = undefined;
				assert.ok(overtaken);
				await kite.work({ end: Date.now() + 2 * HOUR });
				await deliveredOnce(kite, "overtaken");
			});
	});

	test(`a mail stored just before a restore empties the tables is stored again (${runtime})`, LIMIT, async (t) => {
		const kite = await small(t);
		const id = await kite.backUp();
		await arrive(kite, "just-before");
		let started = false;
		kite.on.read = async (sql) => {
			// Asked for after the row is there.
			if (started || !/FROM [`"]?webhooks\b/i.test(sql)) return;
			started = true;
			assert.equal((await stored(kite, "just-before")).length, 1);
			await restoreHalfway(kite, id);
		};
		await kite.deliver(kite.queue.splice(kite.queue.findIndex(isMail), 1)[0].body);
		kite.on.read = undefined;
		assert.ok(started);
		assert.equal((await stored(kite, "just-before")).length, 0);
		await kite.work({ end: Date.now() + 2 * HOUR });
		await deliveredOnce(kite, "just-before");
	});

	test(`a restore that begins while nobody is found keeps the original (${runtime})`, LIMIT, async (t) => {
		const kite = await small(t);
		const id = await kite.backUp();
		const { original } = await arrive(kite, "nobody");
		const { body } = kite.queue.splice(kite.queue.findIndex(isMail), 1)[0];
		let started = false;
		kite.on.read = async (sql) => {
			// The last question before the original goes: whether a message names it.
			if (started || !/FROM [`"]?messages\b.*raw_r2_key[`"]? = \?/is.test(sql)) return;
			started = true;
			await restoreHalfway(kite, id);
		};
		await kite.deliver({ ...body, to: "nobody@example.com" });
		kite.on.read = undefined;
		assert.ok(started);
		assert.ok(await kite.files.get(original), "the restored data may still know the address");
		await kite.work({ end: Date.now() + 2 * HOUR });
		assert.equal(await kite.files.get(original), null);
	});

	test(`an address that does not exist is refused, but not during a restore (${runtime})`, LIMIT, async (t) => {
		const kite = await small(t);
		const id = await kite.backUp();
		const before = await arrive(kite, "nobody", "nobody@example.com");
		assert.deepEqual([before.refused.length, before.original], [1, undefined]);
		await restoreHalfway(kite, id);
		const { refused, original } = await arrive(kite, "nobody", "nobody@example.com");
		assert.deepEqual(refused, []);
		await kite.work({ end: Date.now() + 2 * HOUR });
		assert.equal(await kite.files.get(original), null, "nobody gets it, so nothing keeps it");
		kite.wait(MINUTE);
		assert.equal((await arrive(kite, "nobody", "nobody@example.com")).refused.length, 1);
	});

	test(`mail of a connected account waits for the restore (${runtime})`, LIMIT, async (t) => {
		const kite = await small(t);
		await kite.run("DELETE FROM external_accounts");
		await kite.run(
			`INSERT INTO external_accounts (id, user_id, mailbox_id, label, address, preset, auth_kind, imap_host, imap_port, imap_security, username, status, created_at, updated_at)
			 VALUES ('account', 'owner', 'mailbox-a', 'Other', 'alex@provider.test', 'other', 'password', 'imap.provider.test', 993, 'tls', 'alex', 'ok', 1, 1)`,
		);
		const id = await kite.backUp();
		await restoreUntil(kite, id, async () => !(await kite.DB.prepare("SELECT 1 FROM users").first()));
		const key = "external/account/1/7.eml";
		await kite.files.put(key, mime("synced"));
		kite.env.APP_ENCRYPTION_KEY = "an invented key of enough characters";
		const source = { kind: "external", accountId: "account", read: false, starred: false };
		await kite.deliver({ from: "sam@outside.test", to: "alex@provider.test", rawR2Key: key, source });
		assert.ok(await kite.files.get(key), "the message is gone");
		assert.equal(kite.queue.filter(isMail).length, 1);
		await kite.work({ end: Date.now() + 2 * HOUR });
		await deliveredOnce(kite, "synced");
	});
}

/** One SMTP conversation; answers the replies to RCPT and to the message. */
async function smtp(port, to, raw) {
	const socket = connect(port, "127.0.0.1");
	const replies = [];
	let wake = () => {};
	socket.on("data", (chunk) => {
		for (const line of chunk.toString().split("\r\n")) if (/^\d{3} /.test(line)) replies.push(line);
		wake();
	});
	const answer = async () => {
		while (!replies.length) await new Promise((resolve) => (wake = resolve));
		return replies.shift();
	};
	const say = (text) => (socket.write(text), answer());
	await answer();
	await say("EHLO outside.test\r\n");
	await say("MAIL FROM:<sam@outside.test>\r\n");
	const recipient = await say(`RCPT TO:<${to}>\r\n`);
	let message = null;
	if (recipient.startsWith("250")) {
		await say("DATA\r\n");
		message = await say(`${Buffer.from(raw).toString()}.\r\n`);
	}
	socket.destroy();
	return { recipient, message };
}

test("the SMTP listener takes mail for any address during a restore only", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite, { mails: 3 });
	const id = await kite.backUp();
	const server = lib.startSmtpListener(kite.env, {}, { port: 0, host: "127.0.0.1", maxSize: 1e6, tls: null });
	t.after(() => server.close());
	await once(server.server, "listening");
	const { port } = server.server.address();
	assert.match((await smtp(port, "nobody@example.com")).recipient, /^550/);
	await restoreUntil(kite, id, async () => !(await kite.DB.prepare("SELECT 1 FROM users").first()));
	const { recipient, message } = await smtp(port, "alex@example.com", mime("smtp"));
	assert.match(recipient, /^250/);
	assert.match(message, /^250/);
	await kite.work({ end: Date.now() + 2 * HOUR });
	await deliveredOnce(kite, "smtp");
	kite.wait(MINUTE);
	assert.match((await smtp(port, "nobody@example.com")).recipient, /^550/);
});

test("a Resend notice during a restore is checked and its mail fetched after it", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite, { mails: 3 });
	const secret = Buffer.from("a secret of the hook").toString("base64");
	await kite.run("INSERT OR IGNORE INTO app_settings (id, updated_at) VALUES ('default', 1)");
	await kite.run("UPDATE app_settings SET resend_webhook_secret = ?, resend_api_key = 're_test'", `whsec_${secret}`);
	await kite.run("UPDATE domains SET receiving_provider = 'resend'");
	const id = await kite.backUp();
	const previous = globalThis.__kiteNodeEnv;
	globalThis.__kiteNodeEnv = kite.env;
	t.after(() => (globalThis.__kiteNodeEnv = previous));
	t.mock.method(globalThis, "fetch", async (input) => {
		const { href } = new URL(input instanceof Request ? input.url : input);
		if (href.endsWith("/raw")) return new Response(mime("resend"));
		return Response.json({
			id: "email-1",
			from: "sam@outside.test",
			to: ["alex@example.com"],
			created_at: "2026-10-01T02:00:00Z",
			raw: { download_url: "https://files.resend.test/raw" },
		});
	});
	const notify = (key) => {
		const body = JSON.stringify({ type: "email.received", data: { email_id: "email-1" } });
		const timestamp = String(nowSeconds());
		const signature = createHmac("sha256", Buffer.from(key, "base64")).update(`msg.${timestamp}.${body}`);
		const headers = {
			"svix-id": "msg",
			"svix-timestamp": timestamp,
			"svix-signature": `v1,${signature.digest("base64")}`,
		};
		return lib.resendRoute.POST(new Request("https://kite.test/api/inbound/resend", { method: "POST", body, headers }));
	};
	const unsigned = () =>
		lib.resendRoute.POST(new Request("https://kite.test/api/inbound/resend", { method: "POST", body: "{}" }));
	await kite.run("UPDATE app_settings SET resend_webhook_secret = NULL");
	assert.equal((await unsigned()).status, 503, "not set up here");
	await kite.run("UPDATE app_settings SET resend_webhook_secret = ?", `whsec_${secret}`);
	assert.equal((await unsigned()).status, 401);
	const forged = Buffer.from("made up").toString("base64");
	assert.equal((await notify(forged)).status, 401);
	await restoreUntil(kite, id, async () => !(await kite.DB.prepare("SELECT 1 FROM users").first()));
	const cameIn = nowSeconds();
	assert.equal((await notify(secret)).status, 200);
	assert.equal((await notify(forged)).status, 200);
	assert.equal((await unsigned()).status, 401);
	assert.equal(kite.queue.filter(isMail).length, 2);
	// Longer than a signature is good for.
	const [hook, forgery] = kite.queue.filter(isMail);
	kite.queue.splice(0, kite.queue.length, ...kite.queue.filter((message) => !isMail(message)));
	await finishRestore(kite);
	kite.wait(HOUR);
	await kite.deliver(forgery.body);
	assert.equal(kite.queue.length, 0, "a forged notice brings nothing");
	await kite.deliver(hook.body);
	await kite.work();
	assert.equal((await deliveredOnce(kite, "resend")).created_at, cameIn);
});

test(
	"SES keeps a mail long enough for a restore, and its notice is done once the mail is in Kite",
	LIMIT,
	async (t) => {
		const kite = await fixture(t, openSqlite, { mails: 3 });
		const topicArn = "arn:aws:sns:eu-west-1:1:mailflare-inbound";
		const receiving = { region: "eu-west-1", accountId: "1", bucket: "bucket-1", topicArn, ruleSet: "r", token: "t" };
		const aws = { region: "eu-west-1", accessKeyId: "id", secretAccessKey: "made up" };
		await kite.run(
			"UPDATE app_settings SET ses_receiving = ?, aws_config = ?",
			...[receiving, aws].map(JSON.stringify),
		);
		const id = await kite.backUp();
		const previous = globalThis.__kiteNodeEnv;
		globalThis.__kiteNodeEnv = kite.env;
		t.after(() => (globalThis.__kiteNodeEnv = previous));
		const asked = [];
		let removed = async () => {};
		t.mock.method(globalThis, "fetch", async (input, init) => {
			const url = new URL(input instanceof Request ? input.url : input);
			const method = init?.method ?? input.method ?? "GET";
			if (url.search.startsWith("?lifecycle")) {
				const { value } = await kite.DB.prepare("SELECT ses_receiving AS value FROM app_settings").first();
				asked.push([String(init.body).match(/<Days>(\d+)</)[1], !!value]);
			}
			if (method === "DELETE") await removed();
			return new Response(method === "GET" ? mime("ses") : null);
		});
		await restoreUntil(kite, id, async () => !(await kite.DB.prepare("SELECT 1 FROM users").first()));
		assert.deepEqual(asked, [["30", true]]);
		const mail = { source: "sam@outside.test", messageId: "m1", commonHeaders: {}, headers: [] };
		const action = { type: "S3", bucketName: "bucket-1", objectKey: "inbound/m1" };
		const receipt = { recipients: ["alex@example.com"], action };
		const Message = JSON.stringify({ notificationType: "Received", mail, receipt });
		const body = JSON.stringify({ Type: "Notification", TopicArn: topicArn, Message });
		const url = "https://kite.test/api/inbound/ses?token=t";
		const cameIn = nowSeconds();
		assert.equal((await lib.sesRoute.POST(new Request(url, { method: "POST", body }))).status, 200);
		const [notice] = kite.queue.splice(kite.queue.findIndex(isMail), 1);
		await finishRestore(kite);
		kite.wait(HOUR);
		// Another restore starts when the mail is Kite's and SES's copy goes.
		removed = () => restoreHalfway(kite, id);
		await kite.deliver(notice.body);
		assert.deepEqual(
			kite.queue.filter(isMail).map((message) => message.body.kind),
			[undefined],
			"only the mail itself waits",
		);
		await kite.work({ end: Date.now() + 2 * HOUR });
		assert.equal((await deliveredOnce(kite, "ses")).created_at, cameIn);
	},
);
