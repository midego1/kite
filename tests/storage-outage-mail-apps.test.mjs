import assert from "node:assert/strict";
import test from "node:test";
import bcrypt from "bcryptjs";
import { app, DAY, HOUR, MINUTE, outageFixture } from "./support/storage-outage.mjs";

/**
 * What keeps the answer it gets (a mail app, an API client, the spam filter, Money Watch) never takes the plain text of
 * a formatted mail for the whole mail while its HTML may still come.
 */
const RUNTIMES = ["node", "cloudflare"];
const SITUATIONS = RUNTIMES.flatMap((runtime) =>
	["blocked", "network", "config"].map((outage) => ({ runtime, outage, name: `${runtime}, ${outage}` })),
);
const API_KEY = "epk_invented_key_for_mail_app_tests";
const HTML = `<p>A long <a href="https://casino.example.org/win">letter</a></p>`;
const BODY = ["id", "htmlBody", "bodyValues"];

/** Statuses and codes a store that still answers lookups can refuse a read with. */
const READ_FAULTS = {
	500: { status: 500, code: "InternalError" },
	502: { status: 502, code: "BadGateway" },
	503: { status: 503, code: "SlowDown" },
	504: { status: 504, code: "GatewayTimeout" },
	403: { status: 403, code: "AccessDenied" },
	429: { status: 429, code: "TooManyRequests" },
	"KMS key off": { status: 400, code: "KMS.DisabledException" },
	"lost connection": "network",
};

async function fixture(t, options) {
	const kite = await outageFixture(t, options);
	kite.database.db
		.prepare(
			`INSERT INTO api_keys (id, user_id, name, prefix, key_hash, scopes, created_at) VALUES ('key', 'owner', 'Key', ?, ?, '["jmap","read"]', 1)`,
		)
		.run(API_KEY.slice(0, 12), bcrypt.hashSync(API_KEY, 4));
	return kite;
}

/** A formatted mail; `stored` when its HTML is an object of its own, else it is in the row. */
function addMail({ database, objects }, id, { stored = true } = {}) {
	const key = `bodies/${id}.html`;
	if (stored) objects.put(key, HTML);
	database.db
		.prepare(
			`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, text_body, html_body, html_body_key, body_size, created_at)
			 VALUES (?, 'owner', 'mbx', 'inbound', 'jan@example.net', 'owner@example.com', 'Letter', 'received', 'A long letter', ?, ?, ?, 1)`,
		)
		.run(id, stored ? null : HTML, stored ? key : null, stored ? HTML.length + 13 : null);
	return key;
}

async function jmap(kite, method, args) {
	const [[name, result]] = await jmapCalls(kite, [[method, args, "a"]]);
	return { name, result };
}

/** One request with several calls, as mail apps send them. */
async function jmapCalls(kite, calls) {
	const response = await app.handleJmapRequest(
		new Request("https://kite.test/jmap/api", {
			method: "POST",
			headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
				methodCalls: calls.map(([method, args, id]) => [method, { accountId: "owner", ...args }, id]),
			}),
		}),
		kite.env,
	);
	return (await response.json()).methodResponses;
}
const getBodies = (kite, ids, properties = BODY) =>
	jmap(kite, "Email/get", { ids, properties, fetchHTMLBodyValues: true, fetchTextBodyValues: true });
const htmlOf = (email) => email.bodyValues[email.htmlBody[0].partId]?.value;
const TEXT = "A long letter";
async function list(kite, search = "") {
	const response = await kite.get(app.apiMessagesRoute, {}, search, { Authorization: `Bearer ${API_KEY}` });
	return { status: response.status, headers: response.headers, body: await response.json() };
}

for (const { runtime, outage, name } of SITUATIONS) {
	test(`a mail app is told to come back, and then gets the whole mail (${name})`, async (t) => {
		const kite = await fixture(t, { runtime });
		addMail(kite, "far");
		addMail(kite, "near", { stored: false });
		kite.setOutage(outage);

		for (const properties of [BODY, ["bodyStructure"], ["textBody"], undefined]) {
			const refused = await getBodies(kite, ["far", "near"], properties);
			assert.deepEqual([refused.name, refused.result.type], ["error", "serverUnavailable"]);
			assert.doesNotMatch(JSON.stringify(refused), /secret detail/);
		}
		// What needs no HTML is answered as always, and so is every mail whose HTML is at hand.
		const before = kite.state.storeRequests;
		const { result: summary } = await getBodies(kite, ["far"], ["id", "subject", "preview", "size", "keywords"]);
		assert.equal(summary.list[0].size, HTML.length + 13);
		assert.equal(kite.state.storeRequests, before, "a list asks the storage for nothing");
		const { result: near } = await getBodies(kite, ["near", "nowhere"]);
		assert.equal(htmlOf(near.list[0]), HTML);
		assert.deepEqual(near.notFound, ["nowhere"]);

		const sameBody = { "keywords/$seen": true, htmlBody: [] };
		const { result: changed } = await jmap(kite, "Email/set", { update: { far: sameBody } });
		assert.equal(changed.notUpdated.far.type, "serverFail", "not told that it changed the body");
		const { result: read } = await jmap(kite, "Email/set", {
			update: { far: { "keywords/$seen": true, subject: "Letter" } },
		});
		assert.ok("far" in read.updated, JSON.stringify(read));

		const api = await list(kite);
		assert.deepEqual([api.status, api.body.code], [503, "BODY_UNAVAILABLE"]);
		assert.ok(Number(api.headers.get("retry-after")) > 0);
		assert.match(api.headers.get("cache-control"), /no-store/);

		kite.setOutage(null);
		const { result } = await getBodies(kite, ["far", "near"]);
		assert.deepEqual(result.list.map(htmlOf), [HTML, HTML]);
		assert.deepEqual(
			(await list(kite)).body.messages.map((row) => [row.htmlBody, row.bodyUnavailable]),
			[
				[HTML, undefined],
				[HTML, undefined],
			],
		);
	});
}

for (const runtime of RUNTIMES) {
	test(`a mail app that keeps what it gets is not handed the plain text of a body the store refuses (${runtime})`, async (t) => {
		const kite = await fixture(t, { runtime });
		const key = addMail(kite, "far");
		for (const id of ["one", "two"]) addMail(kite, id);
		kite.state.fault = (method, path) => (method === "GET" && path === `/mail/${key}` ? READ_FAULTS[403] : null);

		for (const ids of [["far", "one", "two"], ["far"]]) {
			const { name, result } = await getBodies(kite, ids);
			assert.deepEqual([name, result.type], ["error", "serverFail"]);
			assert.ok(!JSON.stringify(result).includes(TEXT), JSON.stringify(result));
		}
		assert.equal((await list(kite)).body.messages.find((row) => row.id === "far").bodyUnavailable, true);
	});

	for (const [name, fault] of Object.entries(READ_FAULTS))
		test(`one body that cannot be read is refused, not handed as plain text (${runtime}, ${name})`, async (t) => {
			const kite = await fixture(t, { runtime });
			const [[, start]] = await jmapCalls(kite, [["Email/get", { ids: [] }, "s"]]);
			const key = addMail(kite, "far");
			for (const id of ["one", "two"]) addMail(kite, id);
			kite.state.fault = (method, path) => (method === "GET" && path === `/mail/${key}` ? fault : null);
			const everyMail = async () => {
				// What Ltt.rs and the like send for new mail: they ask for all of it and move their state on.
				const [[, changes], [name, got]] = await jmapCalls(kite, [
					["Email/changes", { sinceState: start.state }, "c"],
					[
						"Email/get",
						{
							"#ids": { resultOf: "c", name: "Email/changes", path: "/created" },
							properties: [...BODY, "threadId"],
							fetchHTMLBodyValues: true,
						},
						"g",
					],
				]);
				assert.deepEqual(changes.created.toSorted(), ["far", "one", "two"]);
				assert.deepEqual([name, got.type], ["error", "serverFail"], JSON.stringify(got));
				assert.ok(!JSON.stringify(got).includes(TEXT));
				// Alone too: a refused body is not handed over as plain text either.
				const alone = await getBodies(kite, ["far", "nowhere"]);
				assert.deepEqual([alone.name, alone.result.type], ["error", "serverFail"]);
				assert.ok(!JSON.stringify(alone.result).includes(TEXT));
				// A mail whose body is at hand is answered as always.
				const good = await getBodies(kite, ["one", "two"]);
				assert.deepEqual(good.result.list.map(htmlOf), [HTML, HTML]);
			};
			await everyMail();
			await kite.advance(30 * HOUR);
			await everyMail();

			const api = await list(kite);
			assert.equal(api.status, 200);
			const marked = Object.fromEntries(api.body.messages.map((row) => [row.id, row.bodyUnavailable]));
			assert.deepEqual(marked, { far: true, one: undefined, two: undefined });

			// A client that sends a body property back is told that the mail could not be compared, not that it changed.
			const { result: written } = await jmap(kite, "Email/set", {
				update: { far: { "keywords/$seen": true, bodyValues: { t: { value: TEXT } } } },
			});
			assert.deepEqual([written.notUpdated.far.type, written.notUpdated.far.description], [
				"serverFail",
				"A message body could not be read from the mail storage. Try again later.",
			]);
			const { result: read } = await jmap(kite, "Email/set", { update: { far: { "keywords/$seen": true } } });
			assert.ok("far" in read.updated, JSON.stringify(read));

			kite.state.fault = null;
			assert.deepEqual((await getBodies(kite, ["far", "one", "two"])).result.list.map(htmlOf), [HTML, HTML, HTML]);
		});

	test(`a body that is gone for good, or archived, shows its text as before (${runtime})`, async (t) => {
		const kite = await fixture(t, { runtime });
		kite.objects.remove(addMail(kite, "gone"));
		kite.objects.refuse(addMail(kite, "archived"));
		const { result } = await getBodies(kite, ["gone", "archived"], ["id", "textBody", "bodyValues"]);
		assert.deepEqual(
			result.list.map((email) => email.bodyValues[email.textBody[0].partId].value),
			["A long letter", "A long letter"],
		);
		// The size does not depend on what was asked with it, so a mail sent back with it is not refused.
		const { result: sized } = await getBodies(kite, ["gone", "archived"], ["size", "textBody"]);
		const { result: alone } = await getBodies(kite, ["gone", "archived"], ["size"]);
		assert.deepEqual(
			sized.list.map((email) => email.size),
			alone.list.map((email) => email.size),
		);
		const seen = { "keywords/$seen": true, size: sized.list[0].size };
		const { result: written } = await jmap(kite, "Email/set", { update: { gone: seen } });
		assert.ok("gone" in written.updated, JSON.stringify(written));
		const api = await list(kite);
		assert.deepEqual([api.status, api.body.messages.map((row) => row.bodyUnavailable)], [200, [undefined, undefined]]);
	});

	test(`a cold store that refuses everything is an outage, one mail in it is not (${runtime})`, async (t) => {
		const kite = await fixture(t, { runtime });
		const key = addMail(kite, "far");
		// New mail goes to the default store, which answers; this one was moved to the other.
		kite.database.db.exec("DELETE FROM storage_routes");
		kite.database.db
			.prepare(
				"INSERT INTO object_locations (key, object_class, store_id, size, moved_at) VALUES (?, 'mail', 'sto_mail', 10, 1)",
			)
			.run(key);
		app.clearStorageConfigCache();
		assert.equal(htmlOf((await getBodies(kite, ["far"])).result.list[0]), HTML);

		for (const fault of [READ_FAULTS[503], READ_FAULTS[429], READ_FAULTS[500], "network"]) {
			kite.state.fault = () => fault;
			assert.equal((await getBodies(kite, ["far"])).result.type, "serverUnavailable");
			assert.equal((await list(kite)).status, 503);
			kite.state.fault = (method, path) => (method === "GET" && path === `/mail/${key}` ? fault : null);
			const { result } = await getBodies(kite, ["far"]);
			assert.equal(result.type, "serverFail");
			assert.ok(!JSON.stringify(result).includes(TEXT));
			assert.equal((await list(kite)).body.messages[0].bodyUnavailable, true);
		}
	});

	test(`a store that fails by chance loses no mail and says nothing is gone (${runtime})`, async (t) => {
		const kite = await fixture(t, { runtime });
		const ids = Array.from({ length: 12 }, (_, index) => `m${index}`);
		for (const id of ids) addMail(kite, id);
		let seed = 7;
		kite.state.fault = () => ((seed = (seed * 48271) % 2147483647) % 100 < 30 ? READ_FAULTS[500] : null);
		let whole = 0;
		for (let round = 0; round < 60; round++) {
			const asked = ids.slice(round % 9, (round % 9) + 4);
			const { name, result } = await getBodies(kite, asked);
			if (name === "error") {
				assert.ok(["serverUnavailable", "serverFail"].includes(result.type));
				if (result.type === "serverFail") assert.ok(!JSON.stringify(result).includes(TEXT));
				continue;
			}
			assert.deepEqual([result.list.map((email) => email.id).toSorted(), result.notFound], [asked.toSorted(), []]);
			for (const email of result.list) {
				assert.equal(htmlOf(email), HTML);
				whole += 1;
			}
		}
		assert.ok(whole > 20, `${whole} whole mails`);
	});
}

const spamRow = (kite) =>
	kite.all("SELECT classification, training_tokens AS tokens FROM spam_feedback WHERE message_id = 'far'")[0];
const learned = (kite) =>
	kite.all("SELECT token, spam_count AS spam, ham_count AS ham FROM spam_token_stats ORDER BY token");
const report = (kite, as = "spam") =>
	app.applySpamFeedbackWithReceipt(kite.env, { id: "owner", role: "admin", isPrimaryAdmin: true }, "far", as);

/** What a report teaches when the storage answers. */
async function learnedNormally(t, runtime) {
	const kite = await fixture(t, { runtime });
	addMail(kite, "far");
	await report(kite);
	assert.deepEqual(kite.waiting, [], "nothing is left for later");
	const all = learned(kite);
	assert.ok(all.some(({ token }) => /casino/.test(token)));
	return all;
}

for (const { runtime, outage, name } of SITUATIONS)
	test(`a spam report in an outage works at once and learns the rest later, once (${name})`, async (t) => {
		let whole;
		await t.test("without an outage", async (inner) => (whole = await learnedNormally(inner, runtime)));
		await t.test("with one", async (inner) => {
			const kite = await fixture(inner, { runtime });
			addMail(kite, "far");
			kite.setOutage(outage);
			const { receiptId } = await report(kite);
			assert.equal(kite.all("SELECT status FROM messages")[0].status, "spam");
			assert.ok(learned(kite).length > 0 && learned(kite).length < whole.length);
			const again = structuredClone(kite.waiting.find(({ body }) => body.kind === "spam.learn_rest"));
			await kite.advance(20 * MINUTE);
			kite.setOutage(null);
			await kite.advance(HOUR);
			for (const row of whole)
				assert.deepEqual(
					learned(kite).find(({ token }) => token === row.token),
					row,
				);
			const settled = learned(kite);
			await kite.consume(again);
			assert.deepEqual(learned(kite), settled, "delivered twice, it counts once");
			assert.equal(await app.undoSpamReceipt(kite.env, "far", receiptId), "undone");
			assert.deepEqual(learned(kite), [], "Undo takes all of it back, with the rows learned later");
			assert.deepEqual(kite.all("SELECT type, key FROM spam_reputation"), []);
			assert.equal(spamRow(kite), undefined);
		});
	});

test("what a report still had to learn follows a changed mind, ends with an undo, and ends after a day", async (t) => {
	await t.test("changed to not spam", async (inner) => {
		const kite = await fixture(inner);
		addMail(kite, "far");
		kite.setOutage("network");
		await report(kite);
		await report(kite, "ham");
		kite.setOutage(null);
		await kite.advance(HOUR);
		assert.ok(learned(kite).every(({ spam }) => spam === 0));
		assert.equal(learned(kite).find(({ token }) => /casino/.test(token)).ham, 1);
	});
	await t.test("changed at the moment the rest is learned", async (inner) => {
		const kite = await fixture(inner);
		addMail(kite, "far");
		kite.setOutage("network");
		await report(kite);
		const rest = kite.waiting.splice(0).find(({ body }) => body.kind === "spam.learn_rest");
		kite.setOutage(null);
		await kite.advance(MINUTE);
		// The rest is learned after the new report read what was trained and before it writes.
		const batch = kite.env.DB.batch;
		let raced = false;
		kite.env.DB.batch = async function (...args) {
			if (!raced) {
				raced = true;
				await kite.consume(structuredClone(rest));
			}
			return batch.apply(this, args);
		};
		await report(kite, "ham");
		kite.env.DB.batch = batch;
		assert.ok(raced);
		assert.ok(
			learned(kite).every(({ spam, ham }) => spam === 0 && ham === 1),
			"every word moved, once",
		);
		assert.ok(learned(kite).some(({ token }) => /casino/.test(token)));
	});
	await t.test("undone", async (inner) => {
		const kite = await fixture(inner);
		addMail(kite, "far");
		kite.setOutage("network");
		const { receiptId } = await report(kite);
		await app.undoSpamReceipt(kite.env, "far", receiptId);
		kite.setOutage(null);
		await kite.advance(HOUR);
		assert.ok(learned(kite).every(({ spam, ham }) => spam === 0 && ham === 0));
	});
	await t.test("delivered twice at the same moment, with no room for more words", async (inner) => {
		const kite = await fixture(inner);
		addMail(kite, "far");
		const words = Array.from({ length: 600 }, (_, index) => `word${index}`).join(" ");
		kite.database.db.prepare("UPDATE messages SET text_body = ? WHERE id = 'far'").run(words);
		kite.setOutage("network");
		const { receiptId } = await report(kite);
		const rest = kite.waiting.find(({ body }) => body.kind === "spam.learn_rest");
		const twice = [structuredClone(rest), structuredClone(rest)];
		kite.waiting.length = 0;
		kite.setOutage(null);
		await kite.advance(MINUTE);
		await Promise.allSettled(twice.map((delivery) => kite.consume(delivery)));
		await kite.advance(HOUR);
		const prints = kite.all("SELECT spam_count AS spam FROM spam_reputation WHERE type = 'fingerprint'");
		assert.ok(prints.length > 1 && prints.every(({ spam }) => spam === 1));
		assert.equal(await app.undoSpamReceipt(kite.env, "far", receiptId), "undone");
		assert.deepEqual(kite.all("SELECT type, key FROM spam_reputation"), []);
	});
	await t.test("a store that never comes back", async (inner) => {
		const kite = await fixture(inner);
		addMail(kite, "far");
		kite.setOutage("network");
		await report(kite);
		const text = learned(kite);
		await kite.advance(2 * DAY);
		assert.ok(!kite.waiting.some(({ body }) => body.kind === "spam.learn_rest"));
		assert.deepEqual(learned(kite), text);
	});
	await t.test("a queue that refuses", async (inner) => {
		const kite = await fixture(inner);
		addMail(kite, "far");
		kite.setOutage("network");
		kite.state.queueDown = () => true;
		assert.ok((await report(kite)).receiptId, "the report stands");
	});
});

/** An invoice whose amount is only in its PDF. */
function addInvoice(kite) {
	const text =
		"BT (Invoice INV-2041) Tj T* (Hosting Co) Tj T* (Amount due: EUR 120.00) Tj T* (Invoice date: 28 Feb 2026) Tj ET";
	const pdf = `%PDF-1.4\n1 0 obj\n<< /Length ${text.length} >>\nstream\n${text}\nendstream\nendobj\n%%EOF\n`;
	kite.objects.put("attachments/inv/pdf", pdf);
	const { db } = kite.database;
	db.exec(`
		INSERT INTO mailbox_agent_settings (mailbox_id, enabled, autonomy, reviewer_user_id, capabilities, updated_at)
			VALUES ('mbx', 1, 'suggest', 'owner', '{}', 1);
		UPDATE app_settings SET agent_enabled = 1, agent_auto_read_enabled = 1;
	`);
	db.prepare(
		`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, text_body, spam_signals, created_at)
		 VALUES ('inv', 'owner', 'mbx', 'inbound', 'Hosting Co <invoices@hosting.example>', 'owner@example.com', 'Invoice INV-2041 from Hosting Co', 'received', 'Your invoice is attached.', '[{"id":"dmarc_passed"}]', ?)`,
	).run(Math.floor(Date.now() / 1000) - 3600);
	db.prepare(
		`INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, created_at)
		 VALUES ('pdf', 'inv', 'invoice.pdf', 'application/pdf', ?, 'attachments/inv/pdf', 1)`,
	).run(pdf.length);
}
const payments = (kite) => kite.all("SELECT amount_minor AS amount, currency FROM finance_payments");
const scan = (kite) => kite.all("SELECT status, scanned, skipped FROM finance_payment_scans")[0];

for (const { runtime, outage, name } of SITUATIONS)
	test(`Money Watch waits for an invoice that is out of reach (${name})`, async (t) => {
		const kite = await fixture(t, { runtime });
		addInvoice(kite);
		kite.setOutage(outage);
		await app.startScan("owner");
		await kite.advance(40 * MINUTE);
		assert.deepEqual([scan(kite).status, scan(kite).skipped, payments(kite)], ["running", 0, []]);
		kite.setOutage(null);
		await kite.advance(20 * MINUTE);
		assert.deepEqual(payments(kite), [{ amount: 12_000, currency: "EUR" }]);
		assert.deepEqual(scan(kite), { status: "done", scanned: 1, skipped: 0 });
	});

test("a Money Watch scan ends when the storage never comes back", async (t) => {
	const kite = await fixture(t);
	addInvoice(kite);
	kite.setOutage("network");
	await app.startScan("owner");
	await kite.advance(26 * HOUR, { cronEvery: 5 * MINUTE });
	assert.deepEqual(scan(kite), { status: "done", scanned: 1, skipped: 1 });
});

const triage = (kite) => {
	kite.database.db.exec(
		`INSERT INTO agent_jobs (id, kind, mailbox_id, source_message_id, reviewer_user_id, status, attempts, next_attempt_at, created_at)
		 VALUES ('job', 'triage', 'mbx', 'inv', 'owner', 'pending', 0, 1, 1)`,
	);
	return kite.raw.AGENT_QUEUE.send({ kind: "agent.triage", jobId: "job" });
};

test("automatic reading tries an invoice again, and ends without its amount when that does not help", async (t) => {
	for (const back of [true, false])
		await t.test(back ? "back after a moment" : "still away", async (inner) => {
			const kite = await fixture(inner);
			addInvoice(kite);
			// Without a model, so a failed answer of one is not what makes it try again.
			kite.database.db.exec("UPDATE app_settings SET agent_external_auto_read_allowed = 0");
			kite.setOutage("network");
			await triage(kite);
			await kite.advance(2 * 1000);
			assert.equal(kite.all("SELECT status FROM agent_jobs")[0].status, "pending", "tried again");
			if (back) kite.setOutage(null);
			await kite.advance(5 * MINUTE);
			assert.equal(kite.all("SELECT status FROM agent_jobs")[0].status, "completed");
			assert.deepEqual(payments(kite), back ? [{ amount: 12_000, currency: "EUR" }] : []);
		});
});
