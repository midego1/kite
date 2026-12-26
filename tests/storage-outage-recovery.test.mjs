import assert from "node:assert/strict";
import test from "node:test";
import { app, DAY, HOUR, MINUTE, outageFixture, receive, SECOND, waitingSend } from "./support/storage-outage.mjs";

/**
 * After an outage of the file storage everything goes on by itself, once, and what waited too long is said: a mail
 * that waits to go out, received mail, and a request to the assistant by mail.
 */
const OUTAGES = [
	["short", "blocked", 2 * MINUTE],
	["short", "network", 2 * MINUTE],
	["long", "blocked", 10 * HOUR],
	["long", "network", 10 * HOUR],
];

for (const [length, kind, ms] of OUTAGES) {
	test(`a ${length} outage (${kind}): a waiting mail goes out by itself, once and with its file`, async (t) => {
		const kite = await outageFixture(t);
		const mail = await waitingSend(kite);
		kite.setOutage(kind);
		await kite.advance(ms);
		assert.equal(kite.state.sent.length, 0);
		assert.deepEqual([mail.message(), mail.job().status], ["queued", "queued"]);
		kite.setOutage(null);
		await kite.advance(HOUR + MINUTE);
		assert.deepEqual([mail.message(), mail.job().status], ["sent", "sent"]);
		await kite.advance(2 * DAY);
		assert.equal(kite.state.sent.length, 1);
		assert.equal(atob(kite.state.sent[0].attachments[0].content), "the file");
	});

	test(`a ${length} outage (${kind}): received mail is delivered, once and with its file`, async (t) => {
		const kite = await outageFixture(t);
		await receive(kite);
		kite.setOutage(kind);
		await kite.advance(ms);
		assert.deepEqual(kite.all("SELECT id FROM messages"), []);
		kite.setOutage(null);
		await kite.advance(HOUR + MINUTE);
		await kite.advance(2 * DAY);
		assert.deepEqual(kite.all("SELECT status, subject FROM messages"), [{ status: "received", subject: "Roof quote" }]);
		assert.deepEqual(kite.all("SELECT filename FROM message_attachments"), [{ filename: "q.txt" }]);
		assert.equal(kite.waiting.length, 0);
	});

	test(`a ${length} outage (${kind}): a request to the assistant is answered, once`, async (t) => {
		for (const accepted of [false, true]) {
			await t.test(accepted ? "accepted before it" : "not yet accepted", async (t) => {
				const kite = await outageFixture(t);
				await receive(kite, { to: "assistant@example.com", from: "owner@example.com" });
				// The inbound message alone, so the outage starts between the two queues.
				if (accepted) await kite.consume(kite.take(kite.waiting[0]));
				kite.setOutage(kind);
				await kite.advance(ms);
				assert.equal(kite.state.objects.size, 1, "the message is kept");
				assert.equal(kite.state.sent.length, 0);
				kite.setOutage(null);
				await kite.advance(HOUR + 10 * MINUTE);
				await kite.advance(2 * DAY);
				assert.deepEqual(kite.all("SELECT status FROM assistant_email_requests"), [{ status: "answered" }]);
				assert.equal(kite.state.sent.length, 1);
				assert.equal(kite.state.asked, 1);
				assert.equal(kite.state.objects.size, 0, "and removed once it is answered");
			});
		}
	});
}

test("a very long outage: a waiting mail fails with a clear text, and goes back to Drafts to be sent again", async (t) => {
	const kite = await outageFixture(t);
	const mail = await waitingSend(kite);
	kite.setOutage("blocked");
	await kite.advance(23 * HOUR);
	assert.equal(mail.message(), "queued");
	await kite.advance(3 * HOUR);
	assert.equal(mail.message(), "failed");
	assert.equal(mail.job().status, "failed");
	const [row] = kite.all("SELECT id, status, user_id AS userId FROM messages");
	const states = await app.loadSendStates(app.getDb(kite.env), [{ ...row, createdAt: new Date() }], "owner");
	assert.match(states.get(mail.messageId).error, /within 24 hours.*Check whether it arrived/);

	// Nothing goes out later without its author, and the edited copy goes out once.
	kite.setOutage(null);
	await kite.advance(2 * DAY);
	assert.equal(kite.state.sent.length, 0);
	assert.equal((await kite.post(app.undoRoute, { messageId: mail.messageId })).status, 200);
	assert.equal(mail.message(), "draft");
	const again = await kite.post(app.sendRoute, {
		from: "owner@example.com",
		to: "to@example.net",
		subject: "Again",
		text: "Hi",
		mailboxId: "mbx",
		draftId: mail.messageId,
	});
	assert.equal(again.status, 200, JSON.stringify(again.body));
	await kite.advance(2 * DAY);
	assert.deepEqual(
		kite.state.sent.map(({ subject }) => subject),
		["Again"],
	);
});

test("a very long outage: received mail is tried for six days and then an administrator is told", async (t) => {
	const kite = await outageFixture(t);
	await receive(kite);
	kite.setOutage("network");
	await kite.advance(5.9 * DAY, { cronEvery: 6 * HOUR });
	const givenUp = () => kite.all("SELECT metadata FROM audit_logs WHERE action = 'email.receive_given_up'");
	assert.equal(givenUp().length, 0);
	assert.equal(kite.waiting.length, 1);
	await kite.advance(6 * HOUR);
	assert.equal(givenUp().length, 1);
	assert.equal(kite.waiting.length, 0);
	assert.equal(kite.state.objects.size, 1, "the raw message is still there");
});

test("a very long outage: received mail is still delivered on the sixth day", async (t) => {
	const kite = await outageFixture(t);
	await receive(kite);
	kite.setOutage("blocked");
	await kite.advance(5.5 * DAY, { cronEvery: 6 * HOUR });
	kite.setOutage(null);
	await kite.advance(2 * HOUR);
	assert.equal(kite.all("SELECT id FROM messages").length, 1);
});

test("a very long outage: the sender of a request reads that it could not be answered, once", async (t) => {
	for (const accepted of [false, true]) {
		await t.test(accepted ? "accepted before it" : "not yet accepted", async (t) => {
			const kite = await outageFixture(t);
			await receive(kite, { to: "assistant@example.com", from: "owner@example.com" });
			if (accepted) await kite.consume(kite.take(kite.waiting[0]));
			kite.setOutage("network");
			await kite.advance(DAY + 2 * HOUR, { cronEvery: 6 * HOUR });
			const reason = "storage_unreachable";
			assert.deepEqual(kite.all("SELECT status, reason FROM assistant_email_requests"), [{ status: "failed", reason }]);
			assert.equal(kite.state.sent.length, 1);
			assert.match(kite.state.sent[0].text, /storage could not be reached for a day.*send it again/i);
			assert.equal(kite.state.asked, 0);
		});
	}
});

test("a request whose message is really gone ends, and its sender is told", async (t) => {
	const kite = await outageFixture(t);
	await receive(kite, { to: "assistant@example.com", from: "owner@example.com" });
	await kite.consume(kite.take(kite.waiting[0]));
	kite.state.objects.clear();
	await kite.advance(MINUTE);
	assert.deepEqual(kite.all("SELECT status, reason FROM assistant_email_requests"), [
		{ status: "failed", reason: "raw_missing" },
	]);
	assert.equal(kite.state.sent.length, 1);
	assert.match(kite.state.sent[0].text, /no longer stored/);
});

test("a request whose queue message could not be sent is picked up by the next try, also at the daily limit", async (t) => {
	const kite = await outageFixture(t);
	kite.database.db.exec("UPDATE user_ai_settings SET assistant_email_daily_limit = 1");
	await receive(kite, { to: "assistant@example.com", from: "owner@example.com" });
	let failures = 1;
	kite.state.queueDown = (name) => name === "kite-agent" && failures-- > 0;
	await kite.advance(10 * MINUTE);
	assert.deepEqual(kite.all("SELECT status FROM assistant_email_requests"), [{ status: "answered" }]);
	assert.equal(kite.state.sent.length, 1);
});

test("two copies of a received message's queue message store it once", async (t) => {
	const kite = await outageFixture(t);
	await receive(kite);
	const [message] = kite.waiting.splice(0);
	await Promise.all([kite.consume(message), kite.consume({ ...message, body: { ...message.body, waitingSince: 1 } })]);
	await kite.advance(DAY);
	assert.equal(kite.all("SELECT id FROM messages").length, 1);
	assert.equal(kite.all("SELECT id FROM message_attachments").length, 1);
});

test("a send that broke off before this version, without a job, can be taken back after ten minutes", async (t) => {
	const kite = await outageFixture(t);
	kite.database.db
		.prepare(
			`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, read, created_at)
			 VALUES ('orphan', 'owner', 'mbx', 'outbound', 'owner@example.com', 'to@example.net', 'queued', 1, ?)`,
		)
		.run(Math.floor(Date.now() / 1000));
	await kite.advance(9 * MINUTE);
	assert.equal((await kite.post(app.undoRoute, { messageId: "orphan" })).status, 409);
	await kite.advance(MINUTE + SECOND);
	assert.equal((await kite.post(app.undoRoute, { messageId: "orphan" })).status, 200);
	assert.deepEqual(kite.all("SELECT status FROM messages"), [{ status: "draft" }]);
});

test("a mail that went out but stayed queued is never offered as unsent once its job is cleaned up", async (t) => {
	const kite = await outageFixture(t);
	const mail = await waitingSend(kite);
	await kite.advance(2 * MINUTE);
	assert.equal(kite.state.sent.length, 1);
	// What a failed write of the sent state left behind before it was tried twice.
	kite.database.db.exec("UPDATE messages SET status = 'queued'");
	const undo = () => kite.post(app.undoRoute, { messageId: mail.messageId });
	assert.deepEqual([(await undo()).status, (await undo()).body.error], [409, "The message has already been sent"]);

	const state = async () => {
		const [row] = kite.all("SELECT id, status, user_id AS userId, created_at AS at FROM messages");
		const rows = [{ ...row, createdAt: new Date(row.at * 1000) }];
		return (await app.loadSendStates(app.getDb(kite.env), rows, "owner")).get(row.id);
	};
	// Whatever the hour of the cleanup, no moment comes at which a missing job reads as "never sent".
	for (let day = 1; day <= 33; day++) {
		t.mock.timers.setTime(Date.now() + DAY);
		globalThis.__testCookies = { ep_session: { value: await app.createSession(kite.env, "owner") } };
		await app.runDatabasePruning(kite.env, new Date());
		const answer = await undo();
		assert.equal(answer.status, 409, `day ${day}`);
		if (mail.job()) continue;
		assert.match(answer.body.error, /no longer knows whether/);
		assert.equal((await state()).outcomeUnknown, true);
	}
	assert.equal(mail.job(), undefined, "the cleanup removed the job");
	assert.equal(mail.message(), "queued");
});

test("a mail left without a job can be taken back only while a finished job would still be there", async (t) => {
	const kite = await outageFixture(t);
	const orphan = (id, age) =>
		kite.database.db
			.prepare(
				`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, read, created_at)
				 VALUES (?, 'owner', 'mbx', 'outbound', 'owner@example.com', 'to@example.net', 'queued', 1, ?)`,
			)
			.run(id, Math.floor((Date.now() - age) / 1000));
	orphan("young", 28 * DAY);
	orphan("old", 29 * DAY + MINUTE);
	assert.equal((await kite.post(app.undoRoute, { messageId: "young" })).status, 200);
	assert.equal((await kite.post(app.undoRoute, { messageId: "old" })).status, 409);
});

test("a late mail whose message already went out is not reported as failed", async (t) => {
	const kite = await outageFixture(t);
	const mail = await waitingSend(kite);
	kite.waiting.splice(0);
	kite.database.db.exec(`
		INSERT INTO webhooks (id, user_id, url, secret, events, enabled, created_at)
			VALUES ('hook', 'owner', 'https://hooks.example.net/kite', 'invented', '["message.failed"]', 1, 1);
		UPDATE messages SET status = 'sent';
	`);
	await kite.advance(DAY + HOUR);
	assert.deepEqual([mail.message(), mail.job().status], ["sent", "failed"]);
	assert.deepEqual(kite.all("SELECT id FROM webhook_deliveries"), []);
});

test("a waiting mail the queue refuses to take again fails at once", async (t) => {
	const kite = await outageFixture(t);
	const mail = await waitingSend(kite);
	const [message] = kite.waiting.splice(0);
	kite.setOutage("network");
	kite.state.queueDown = () => true;
	t.mock.timers.setTime(message.at);
	await kite.consume({ ...message, attempts: 4 });
	assert.deepEqual([mail.message(), mail.job().status], ["failed", "failed"]);
	assert.match(mail.job().error, /could not plan another try/);
});

test("a request the agent queue refuses to take again is still answered, by the cron", async (t) => {
	const kite = await outageFixture(t);
	await receive(kite, { to: "assistant@example.com", from: "owner@example.com" });
	await kite.consume(kite.waiting.shift());
	kite.setOutage("network");
	kite.state.queueDown = (name) => name === "kite-agent";
	await kite.consume({ ...kite.waiting.shift(), attempts: 4 });
	assert.equal(kite.waiting.length, 0);
	kite.state.queueDown = null;
	await kite.advance(DAY, { cronEvery: 30 * MINUTE });
	assert.equal(kite.state.sent.length, 0);
	kite.setOutage(null);
	await kite.advance(2 * HOUR, { cronEvery: 30 * MINUTE });
	const [request] = kite.all("SELECT status, reason FROM assistant_email_requests");
	assert.notEqual(request.status, "queued");
	assert.doesNotMatch(request.reason ?? "", /storage_unreachable/);
	assert.equal(kite.state.sent.length, 1);
	assert.equal(kite.waiting.length, 0);
});

test("a second delivery of a request that was dropped as too large stays silent", async (t) => {
	const kite = await outageFixture(t);
	await receive(kite, { to: "assistant@example.com", from: "owner@example.com" });
	const [message] = kite.waiting.splice(0);
	const [stored] = kite.state.objects.values();
	stored.bytes = new Uint8Array(1024 * 1024 + 1).fill(10);
	await kite.consume(message);
	assert.equal(kite.state.objects.size, 0);
	await kite.consume(message);
	await kite.advance(HOUR);
	assert.deepEqual(kite.all("SELECT id FROM assistant_email_requests"), []);
	assert.equal(kite.state.sent.length, 0);
});

test("a mail that waited for a rule that now only forwards is reported to an administrator", async (t) => {
	const kite = await outageFixture(t);
	kite.database.db.exec(`
		INSERT INTO routing_rules (id, user_id, domain_id, scope, pattern, match_field, match_operator, action, forward_to, keep_copy, priority, created_at)
			VALUES ('fwd', 'owner', 'domain-1', 'domain', 'bare@example.com', 'recipient', 'exact', 'forward', 'elsewhere@partner.test', 0, 5, 1);
	`);
	await receive(kite);
	const [message] = kite.waiting.splice(0);
	await kite.consume({ ...message, body: { ...message.body, to: "bare@example.com", waitingSince: Date.now() } });
	assert.equal(kite.all("SELECT id FROM audit_logs WHERE action = 'email.receive_given_up'").length, 1);
	assert.equal(kite.state.objects.size, 1);
});

test("storage that is back just after the limit does not send the mail: it is marked failed", async (t) => {
	const kite = await outageFixture(t);
	const mail = await waitingSend(kite);
	const [message] = kite.waiting.splice(0);
	t.mock.timers.setTime(message.at + DAY + MINUTE);
	await kite.consume(message);
	assert.equal(kite.state.sent.length, 0);
	assert.deepEqual([mail.message(), mail.job().status], ["failed", "failed"]);
});

test("a send whose queue message is refused leaves nothing, unless Send now was faster", async (t) => {
	const kite = await outageFixture(t);
	kite.state.queueDown = (name) => name === "kite-outbound";
	await assert.rejects(waitingSend(kite), /Queue send failed/);
	for (const table of ["messages", "outbound_jobs", "message_attachments"])
		assert.deepEqual(kite.all(`SELECT id FROM ${table}`), [], table);
	assert.equal(kite.state.objects.size, 0);

	const { send } = kite.raw.OUTBOUND_QUEUE;
	kite.raw.OUTBOUND_QUEUE.send = async (...args) => {
		const [{ id }] = kite.all("SELECT id FROM messages");
		assert.equal((await kite.post(app.sendNowRoute, {}, { messageId: id })).status, 200);
		return send(...args);
	};
	const mail = await waitingSend(kite);
	assert.equal(mail.message(), "sent");
	assert.equal(kite.state.sent.length, 1);
});

test("received mail that cannot be queued again is reported, and giving up waits until it is written down", async (t) => {
	const kite = await outageFixture(t);
	const reports = () => kite.all("SELECT id FROM audit_logs WHERE action = 'email.receive_given_up'").length;
	await receive(kite);
	const [message] = kite.waiting.splice(0);
	kite.setOutage("network");
	kite.state.queueDown = () => true;
	await kite.consume({ ...message, attempts: 4 });
	assert.equal(reports(), 1);

	kite.state.queueDown = null;
	const late = { ...message, attempts: 4, body: { ...message.body, waitingSince: Date.now() - 7 * DAY } };
	kite.database.db.exec(`CREATE TRIGGER no_audit BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, 'no'); END`);
	await kite.consume(late);
	assert.equal(kite.waiting.length, 1, "one more round");
	kite.database.db.exec("DROP TRIGGER no_audit");
	await kite.advance(2 * HOUR);
	assert.equal(reports(), 2);
	assert.equal(kite.waiting.length, 0);
});

test("two requests that end with the same outage get one reply", async (t) => {
	const kite = await outageFixture(t);
	const request = { to: "assistant@example.com", from: "owner@example.com" };
	await receive(kite, { ...request, id: "one" });
	await receive(kite, { ...request, id: "two" });
	kite.setOutage("network");
	await kite.advance(DAY + 2 * HOUR, { cronEvery: 6 * HOUR });
	assert.deepEqual(kite.all("SELECT DISTINCT status FROM assistant_email_requests"), [{ status: "failed" }]);
	assert.equal(kite.state.sent.length, 1);
});

test("a request that could not be measured when it came in is measured before it is read", async (t) => {
	const kite = await outageFixture(t);
	await receive(kite, { to: "assistant@example.com", from: "owner@example.com" });
	await kite.consume(kite.waiting.shift());
	const [stored] = kite.state.objects.values();
	stored.bytes = new Uint8Array(1024 * 1024 + 1).fill(10);
	await kite.advance(HOUR);
	assert.deepEqual(kite.all("SELECT status, reason FROM assistant_email_requests"), [
		{ status: "failed", reason: "mime_limit" },
	]);
	assert.equal(kite.state.sent.length, 0);
});

test("requests that end at the same moment send one reply between them", async (t) => {
	const kite = await outageFixture(t);
	const request = { to: "assistant@example.com", from: "owner@example.com" };
	for (const id of ["one", "two", "three"]) {
		await receive(kite, { ...request, id });
		await kite.consume(kite.waiting.pop());
	}
	kite.setOutage("network");
	t.mock.timers.setTime(Date.now() + DAY + MINUTE);
	await Promise.all(kite.waiting.splice(0).map(kite.consume));
	assert.deepEqual(kite.all("SELECT DISTINCT status FROM assistant_email_requests"), [{ status: "failed" }]);
	assert.equal(kite.state.sent.length, 1);
});

test("requests that waited past midnight still count for the limit of the day they came in", async (t) => {
	const kite = await outageFixture(t);
	kite.database.db.exec("UPDATE user_ai_settings SET assistant_email_daily_limit = 1");
	const request = { to: "assistant@example.com", from: "owner@example.com" };
	await receive(kite, { ...request, id: "one" });
	await receive(kite, { ...request, id: "two" });
	kite.setOutage("network");
	await kite.advance(20 * HOUR);
	kite.setOutage(null);
	await kite.advance(2 * HOUR);
	assert.equal(kite.all("SELECT id FROM assistant_email_requests").length, 1);
	assert.equal(kite.state.sent.length, 1);
	await receive(kite, { ...request, id: "today" });
	await kite.advance(MINUTE);
	assert.equal(kite.state.sent.length, 2, "today's limit is untouched");
});
