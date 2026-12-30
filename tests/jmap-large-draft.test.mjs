import assert from "node:assert/strict";
import test from "node:test";
import bcrypt from "bcryptjs";
import { app, outageFixture } from "./support/storage-outage.mjs";

/**
 * A large imported draft keeps its HTML in the Mail store. Sent from another mail app over JMAP it goes out whole, or
 * not at all: the real import, JMAP handler, send code and storage router, with a store that fails or hangs on order.
 */
const API_KEY = "epk_invented_key_for_large_drafts";
const IDENTITY = "mbx~owner@example.com";
const PICTURE = Buffer.from("an invented picture");
const HTML = `<p>Dear <b>Sam</b>, see <a href="https://example.org/plan">the plan</a>.</p><img src="cid:plan@x">${"<p>One more line of the plan.</p>".repeat(700)}`;
const OWN_TEXT = "Dear Sam, I wrote this text part myself.";

/** The draft as another mail app writes one; `text` null leaves the text part out. */
function draftMime({ html = HTML, text = OWN_TEXT } = {}) {
	const part = (headers, body) => ["--alt", ...headers, "", body];
	return [
		"From: Owner <owner@example.com>",
		"To: Sam <sam@example.net>",
		"Subject: The plan",
		"Message-ID: <large-draft@example.com>",
		"Date: Mon, 02 Mar 2026 08:00:00 +0000",
		"MIME-Version: 1.0",
		"Content-Type: multipart/related; boundary=rel",
		"",
		"--rel",
		"Content-Type: multipart/alternative; boundary=alt",
		"",
		...(text === null ? [] : part(["Content-Type: text/plain; charset=utf-8"], text)),
		...(html === null ? [] : part(["Content-Type: text/html; charset=utf-8"], html)),
		"--alt--",
		"--rel",
		"Content-Type: image/png; name=plan.png",
		"Content-ID: <plan@x>",
		"Content-Disposition: inline; filename=plan.png",
		"Content-Transfer-Encoding: base64",
		"",
		PICTURE.toString("base64"),
		"--rel--",
		"",
	].join("\r\n");
}

async function fixture(t, { runtime, ...mime } = {}) {
	const kite = await outageFixture(t, { runtime });
	const { database, env, all, state } = kite;
	database.db
		.prepare(
			`INSERT INTO api_keys (id, user_id, name, prefix, key_hash, scopes, created_at) VALUES ('key', 'owner', 'Key', ?, ?, '["jmap"]', 1)`,
		)
		.run(API_KEY.slice(0, 12), bcrypt.hashSync(API_KEY, 4));
	const result = await app.importMessagesToMailbox(env, {
		userId: "owner",
		mailboxId: "mbx",
		messages: [{ filename: "plan.eml", raw: new TextEncoder().encode(draftMime(mime)).buffer }],
		destination: { type: "system", section: "drafts" },
	});
	assert.equal(result.imported, 1, JSON.stringify(result));
	const [draft] = all("SELECT id, status, html_body, html_body_key AS key, text_body FROM messages");
	assert.equal(draft.status, "draft");
	const jmap = async (method, args) => {
		const response = await app.handleJmapRequest(
			new Request("https://kite.test/jmap/api", {
				method: "POST",
				headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
				body: JSON.stringify({
					using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"],
					methodCalls: [[method, { accountId: "owner", ...args }, "a"]],
				}),
			}),
			env,
		);
		const [[name, answer]] = (await response.json()).methodResponses;
		assert.equal(name, method, JSON.stringify(answer));
		return answer;
	};
	const submit = (emailId = draft.id) =>
		jmap("EmailSubmission/set", { create: { s: { emailId, identityId: IDENTITY } } });
	const statusOf = (id = draft.id) => all("SELECT status FROM messages WHERE id = ?", id)[0]?.status;
	/** Nothing went out and nothing is left of the try: only the draft, as it was. */
	const nothingSent = () => {
		assert.equal(state.sent.length, 0);
		assert.deepEqual(
			all("SELECT id, status FROM messages").map((row) => ({ ...row })),
			[{ id: draft.id, status: "draft" }],
		);
		assert.equal(all("SELECT id FROM outbound_jobs").length, 0);
	};
	const route = async (handler, method, body, params = {}) => {
		const response = await handler(
			new Request(`https://kite.test/api/drafts/${draft.id}`, {
				method,
				headers: { "Content-Type": "application/json", Origin: "https://kite.test" },
				body: body && JSON.stringify(body),
			}),
			{ params: Promise.resolve({ id: draft.id, ...params }) },
		);
		return { status: response.status, headers: response.headers, body: await response.json() };
	};
	const save = (body) =>
		route(app.draftSaveRoute, "PATCH", {
			mailboxId: "mbx",
			from: "owner@example.com",
			to: "sam@example.net",
			subject: "The plan",
			...body,
		});
	/** The next read of the draft's HTML waits until `release`. */
	const holdBody = () => {
		let release;
		const held = new Promise((resolve) => (release = resolve));
		const get = env.BUCKET.get.bind(env.BUCKET);
		let reached;
		const asked = new Promise((resolve) => (reached = resolve));
		let reads = 0;
		const bucket = new Proxy(env.BUCKET, {
			get(target, name) {
				if (name !== "get") return typeof target[name] === "function" ? target[name].bind(target) : target[name];
				return async (key, ...rest) => {
					if (key === draft.key) {
						reads += 1;
						reached();
						await held;
					}
					return get(key, ...rest);
				};
			},
		});
		const holding = new Proxy(env, { get: (target, name) => (name === "BUCKET" ? bucket : target[name]) });
		return { release, asked, env: holding, reads: () => reads };
	};
	return { ...kite, draft, jmap, submit, statusOf, nothingSent, route, save, holdBody };
}

/** The whole mail reached the provider, once, and the draft is gone. */
function wentOutWhole({ state, all, draft, objects }, answer, { text = OWN_TEXT } = {}) {
	assert.deepEqual(answer.notCreated, {});
	assert.equal(state.sent.length, 1);
	const [mail] = state.sent;
	assert.equal(mail.html.trim(), HTML);
	assert.equal(mail.text.trim(), text);
	assert.deepEqual(mail.to, ['"Sam" <sam@example.net>']);
	assert.equal(mail.attachments.length, 1);
	assert.equal(mail.attachments[0].content_id, "<plan@x>");
	assert.equal(mail.attachments[0].content, PICTURE.toString("base64"));
	const rows = all("SELECT id, status, html_body AS html FROM messages");
	assert.deepEqual([rows.length, rows[0].id, rows[0].status], [1, answer.created.s.id, "sent"]);
	assert.equal(rows[0].html.trim(), HTML, "the copy in Sent is whole too");
	assert.equal(objects.has(draft.key), false, "the draft's own HTML went with it");
}

for (const runtime of ["node", "cloudflare"]) {
	test(`a large imported draft goes out with its markup, its picture and the writer's own text (${runtime})`, async (t) => {
		const kite = await fixture(t, { runtime });
		assert.ok(kite.draft.key && kite.draft.html_body === null, "the HTML is outside the row");
		wentOutWhole(kite, await kite.submit());
	});

	for (const outage of ["blocked", "network", "config"])
		test(`while the storage is away nothing is sent, and the retry sends it whole and once (${runtime}, ${outage})`, async (t) => {
			const kite = await fixture(t, { runtime });
			kite.setOutage(outage);
			for (let tries = 0; tries < 2; tries += 1) {
				const { s } = (await kite.submit()).notCreated;
				assert.equal(s.type, "serverUnavailable");
				assert.match(s.description, /was not sent.*Try again/);
				kite.nothingSent();
			}
			kite.setOutage(null);
			wentOutWhole(kite, await kite.submit());
			const again = (await kite.submit()).notCreated.s;
			assert.deepEqual([again.type, again.properties], ["invalidProperties", ["emailId"]]);
			assert.equal(kite.state.sent.length, 1);
		});
}

for (const [name, fault] of Object.entries({
	"KMS key off": { status: 400, code: "KMS.DisabledException" },
	403: { status: 403, code: "AccessDenied" },
	500: { status: 500, code: "InternalError" },
	503: { status: 503, code: "SlowDown" },
}))
	test(`a store that answers but refuses the HTML (${name}) stops the send until it hands it over`, async (t) => {
		const kite = await fixture(t);
		kite.state.fault = (method, path) => (method === "GET" && path === `/mail/${kite.draft.key}` ? fault : null);
		assert.equal((await kite.submit()).notCreated.s.type, "serverUnavailable");
		kite.nothingSent();
		kite.state.fault = null;
		wentOutWhole(kite, await kite.submit());
	});

test("a picture that is out of reach gives the same answer as the HTML, and the retry works", async (t) => {
	const kite = await fixture(t);
	kite.state.fault = (method, path) =>
		method === "GET" && path.startsWith("/mail/attachments/") ? { status: 503, code: "SlowDown" } : null;
	assert.equal((await kite.submit()).notCreated.s.type, "serverUnavailable");
	kite.nothingSent();
	kite.state.fault = null;
	wentOutWhole(kite, await kite.submit());
});

for (const [name, lose] of [
	["gone", ({ objects, draft }) => objects.remove(draft.key)],
	["archived", ({ objects, draft }) => objects.refuse(draft.key)],
])
	test(`HTML that is ${name} for good refuses the send, says so and leaves the draft`, async (t) => {
		const kite = await fixture(t);
		lose(kite);
		const { s } = (await kite.submit()).notCreated;
		assert.equal(s.type, "forbidden");
		assert.match(s.description, /its formatting can no longer be read/);
		kite.nothingSent();
		// Opened in Kite its writer sees what is left, can save it, and it then goes out from the app too.
		const opened = await kite.route(app.draftOpenRoute, "GET");
		assert.deepEqual([opened.status, opened.body.draft.htmlBody], [200, null]);
		assert.equal((await kite.save({ html: "<p>Again</p>", text: "Again" })).status, 200);
		assert.deepEqual((await kite.submit()).notCreated, {});
		assert.equal(kite.state.sent[0].html, "<p>Again</p>");
	});

test("a store that hangs gives an answer in time, and the late HTML sends nothing", async (t) => {
	const kite = await fixture(t);
	const hold = kite.holdBody();
	const real = globalThis.setTimeout;
	const waits = [];
	t.mock.method(globalThis, "setTimeout", (run, ms, ...rest) => {
		if (ms !== 20_000) return real(run, ms, ...rest);
		waits.push(run);
		return real(() => {}, 0);
	});
	const answer = submitWith(kite, hold.env);
	await Promise.race([hold.asked, answer]);
	assert.equal(waits.length, 1);
	waits[0]();
	assert.equal((await answer).notCreated.s.type, "serverUnavailable");
	kite.nothingSent();
	hold.release();
	await new Promise((resolve) => real(resolve, 20));
	kite.nothingSent();
	wentOutWhole(kite, await kite.submit());
});

/** The same submission with another environment, as a second request to the server. */
async function submitWith({ draft }, env) {
	const response = await app.handleJmapRequest(
		new Request("https://kite.test/jmap/api", {
			method: "POST",
			headers: { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"],
				methodCalls: [
					[
						"EmailSubmission/set",
						{ accountId: "owner", create: { s: { emailId: draft.id, identityId: IDENTITY } } },
						"a",
					],
				],
			}),
		}),
		env,
	);
	return (await response.json()).methodResponses[0][1];
}

test("an app that asks again while the first request still waits for the storage sends the mail once", async (t) => {
	const kite = await fixture(t);
	const hold = kite.holdBody();
	const answers = [submitWith(kite, hold.env), submitWith(kite, hold.env), submitWith(kite, hold.env)];
	for (let turn = 0; turn < 5000 && hold.reads() < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
	assert.equal(hold.reads(), 3, "all three wait for the same HTML");
	hold.release();
	const all = await Promise.all(answers);
	const sent = all.filter((answer) => answer.created.s);
	assert.equal(sent.length, 1, JSON.stringify(all));
	for (const answer of all)
		if (answer !== sent[0]) assert.match(answer.notCreated.s.type, /^(forbidden|invalidProperties)$/);
	wentOutWhole(kite, sent[0]);
});

test("a try that the provider refused does not stand in the way of the next one", async (t) => {
	const kite = await fixture(t);
	const fetcher = globalThis.fetch;
	const refusing = t.mock.method(globalThis, "fetch", async (input, init) =>
		new URL(String(input)).hostname === "api.resend.com"
			? Response.json({ message: "Try later" }, { status: 500 })
			: fetcher(input, init),
	);
	assert.equal((await kite.submit()).notCreated.s.type, "forbidden");
	assert.equal(kite.statusOf(), "draft");
	refusing.mock.restore();
	assert.deepEqual((await kite.submit()).notCreated, {});
	assert.equal(kite.state.sent.length, 1);
	assert.equal(kite.state.sent[0].html.trim(), HTML);
});

test("a draft that was sent but could not be cleaned up is not sent a second time", async (t) => {
	const kite = await fixture(t);
	const { database } = kite;
	database.db.exec(`CREATE TRIGGER keep_draft BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT, 'busy'); END`);
	assert.deepEqual((await kite.submit()).notCreated, {});
	database.db.exec("DROP TRIGGER keep_draft");
	assert.equal(kite.statusOf(), "draft");
	const { s } = (await kite.submit()).notCreated;
	assert.equal(s.type, "forbidden");
	assert.match(s.description, /Look in Sent/);
	assert.equal(kite.state.sent.length, 1);
});

test("a draft that is deleted while its HTML is on its way is not sent", async (t) => {
	const kite = await fixture(t);
	const hold = kite.holdBody();
	const answer = submitWith(kite, hold.env);
	await Promise.race([hold.asked, answer]);
	assert.equal((await kite.route(app.draftRoute, "DELETE")).status, 200);
	hold.release();
	assert.ok((await answer).notCreated.s);
	assert.deepEqual([kite.state.sent.length, kite.all("SELECT id FROM messages").length], [0, 0]);
});

test("a draft that is changed while its HTML is on its way is not sent, and the new version goes out next", async (t) => {
	const kite = await fixture(t);
	const hold = kite.holdBody();
	const answer = submitWith(kite, hold.env);
	await Promise.race([hold.asked, answer]);
	assert.equal((await kite.save({ html: "<p>Better</p>", text: "Better" })).status, 200);
	hold.release();
	const { s } = (await answer).notCreated;
	assert.deepEqual([s.type, /was changed while/.test(s.description)], ["forbidden", true]);
	kite.nothingSent();
	assert.deepEqual((await kite.submit()).notCreated, {});
	assert.deepEqual([kite.state.sent[0].html, kite.state.sent[0].text], ["<p>Better</p>", "Better"]);
});

test("a picture that is removed while the HTML is on its way stops the send, and the next one goes without it", async (t) => {
	const kite = await fixture(t);
	const hold = kite.holdBody();
	const answer = submitWith(kite, hold.env);
	await Promise.race([hold.asked, answer]);
	const [{ id: attachmentId }] = kite.all("SELECT id FROM message_attachments");
	assert.equal((await kite.route(app.draftFileRoute, "DELETE", undefined, { attachmentId })).status, 200);
	hold.release();
	assert.match((await answer).notCreated.s.description, /was changed while/);
	kite.nothingSent();
	assert.deepEqual((await kite.submit()).notCreated, {});
	const [mail] = kite.state.sent;
	assert.doesNotMatch(mail.html, /cid:/);
	assert.match(mail.html, /<b>Sam<\/b>/);
	assert.equal(mail.attachments?.length ?? 0, 0);
});

test("a picture whose removal is halfway, seen only in the size of the HTML, stops the send too", async (t) => {
	const kite = await fixture(t);
	const hold = kite.holdBody();
	const answer = submitWith(kite, hold.env);
	await Promise.race([hold.asked, answer]);
	// The removal has written the new size, and waits for the store before it deletes the file's row.
	let writeNow;
	const mayWrite = new Promise((resolve) => (writeNow = resolve));
	let writes;
	const writing = new Promise((resolve) => (writes = resolve));
	const put = kite.env.BUCKET.put.bind(kite.env.BUCKET);
	const paused = t.mock.method(kite.env.BUCKET, "put", async (...args) => {
		writes();
		await mayWrite;
		return put(...args);
	});
	const [before] = kite.all("SELECT * FROM messages");
	const [{ id: attachmentId }] = kite.all("SELECT id FROM message_attachments");
	const removal = kite.route(app.draftFileRoute, "DELETE", undefined, { attachmentId });
	await Promise.race([writing, removal]);
	const [halfway] = kite.all("SELECT * FROM messages");
	assert.ok(halfway.body_size < before.body_size);
	assert.deepEqual({ ...halfway, body_size: 0 }, { ...before, body_size: 0 }, "nothing else in the row changed");
	assert.equal(kite.all("SELECT id FROM message_attachments").length, 1, "the file is still named");
	hold.release();
	assert.match((await answer).notCreated?.s?.description ?? "it was sent", /was changed while/);
	kite.nothingSent();
	writeNow();
	assert.equal((await removal).status, 200);
	paused.mock.restore();
	assert.deepEqual((await kite.submit()).notCreated, {});
	assert.doesNotMatch(kite.state.sent[0].html, /cid:/);
});

test("a save that takes only the HTML away while the submission waits stops it", async (t) => {
	const kite = await fixture(t);
	const hold = kite.holdBody();
	const answer = submitWith(kite, hold.env);
	await Promise.race([hold.asked, answer]);
	const [before] = kite.all("SELECT * FROM messages");
	const kept = { to: before.to_addr, subject: before.subject, text: before.text_body };
	assert.equal((await kite.save({ ...kept, html: "" })).status, 200);
	hold.release();
	assert.match((await answer).notCreated.s.description, /was changed while/);
	kite.nothingSent();
	assert.deepEqual((await kite.submit()).notCreated, {});
	assert.deepEqual([kite.state.sent[0].html, kite.state.sent[0].text.trim()], [undefined, OWN_TEXT]);
});

test("text that was typed instead of the HTML is what goes out, and an emptied draft does not come back", async (t) => {
	const kite = await fixture(t);
	assert.equal((await kite.save({ html: "", text: "Only this." })).status, 200);
	const [row] = kite.all("SELECT html_body, html_body_key, body_size FROM messages");
	assert.deepEqual({ ...row }, { html_body: null, html_body_key: null, body_size: null });
	assert.deepEqual((await kite.submit()).notCreated, {});
	assert.deepEqual([kite.state.sent[0].html, kite.state.sent[0].text], [undefined, "Only this."]);
});

/** What a save with an empty body left before releases cleared the key: no body in the row, and the old HTML still named. */
function emptiedBefore({ database, draft }) {
	database.db.prepare("UPDATE messages SET html_body = NULL, text_body = NULL WHERE id = ?").run(draft.id);
}

test("a draft that was emptied before this release opens empty and goes out empty", async (t) => {
	const kite = await fixture(t);
	emptiedBefore(kite);
	const [row] = kite.all("SELECT html_body_key AS key FROM messages");
	assert.ok(row.key && kite.objects.has(row.key), "the old HTML is still there");
	const opened = await kite.route(app.draftOpenRoute, "GET");
	assert.deepEqual([opened.status, opened.body.draft.htmlBody, opened.body.draft.textBody], [200, null, null]);
	const { list } = await kite.jmap("Email/get", { ids: [kite.draft.id], fetchAllBodyValues: true });
	assert.doesNotMatch(JSON.stringify(list), /the plan<|One more line/);

	assert.deepEqual((await kite.submit()).notCreated, {});
	assert.equal(kite.state.sent.length, 1);
	assert.doesNotMatch(JSON.stringify(kite.state.sent[0]), /One more line|example\.org\/plan/);
	assert.equal(kite.state.sent[0].html, undefined);
});

test("a draft that was emptied before this release opens while the storage is away", async (t) => {
	const kite = await fixture(t);
	emptiedBefore(kite);
	kite.setOutage("network");
	assert.equal((await kite.route(app.draftOpenRoute, "GET")).status, 200);
});

test("a large draft of pictures alone, without a word of text, keeps its HTML", async (t) => {
	const html = `<p><img src="cid:plan@x"></p>${"<p><br></p>".repeat(2_000)}`;
	const kite = await fixture(t, { html, text: null });
	assert.ok(kite.draft.key);
	assert.equal(kite.draft.text_body?.trim(), "", "an empty text body, never none");
	assert.match((await kite.route(app.draftOpenRoute, "GET")).body.draft.htmlBody, /cid:plan@x/);
	assert.deepEqual((await kite.submit()).notCreated, {});
	assert.match(kite.state.sent[0].html, /cid:plan@x/);
});

test("a message the database cannot hold is tooLarge, with the size that fits", async (t) => {
	const kite = await fixture(t);
	kite.database.db.exec(
		"CREATE TRIGGER full BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'string or blob too big: SQLITE_TOOBIG'); END",
	);
	const { s } = (await kite.submit()).notCreated;
	assert.deepEqual([s.type, s.maxSize], ["tooLarge", 2_000_000]);
	assert.match(s.description, /was not sent/);
	kite.nothingSent();
});

test("a draft without a text part goes out with the text Kite derived from its HTML, as from the composer", async (t) => {
	const kite = await fixture(t, { text: null });
	assert.match(kite.draft.text_body, /^\s*Dear \W*Sam\W*, see/);
	wentOutWhole(kite, await kite.submit(), { text: kite.draft.text_body.trim() });
});

for (const [name, mime, expected] of [
	["only text", { html: null }, [undefined, OWN_TEXT]],
	["its HTML in the row", { html: "<p>Short</p>" }, ["<p>Short</p>", OWN_TEXT]],
])
	test(`a draft with ${name} goes out as before, without a read of any HTML object`, async (t) => {
		const kite = await fixture(t, mime);
		assert.equal(kite.draft.key, null);
		kite.state.fault = (_method, path) => (path.startsWith("/mail/bodies/") && _method === "GET" ? "network" : null);
		assert.deepEqual((await kite.submit()).notCreated, {});
		const [mail] = kite.state.sent;
		assert.deepEqual([mail.html?.trim(), mail.text.trim()], expected);
		assert.equal(mail.attachments.length, 1);
	});

test("Kite's composer opens the draft with its markup, or says that it cannot, so a save never flattens it", async (t) => {
	const kite = await fixture(t);
	const opened = await kite.route(app.draftOpenRoute, "GET");
	assert.equal(opened.body.draft.htmlBody.trim(), HTML);

	kite.setOutage("network");
	const away = await kite.route(app.draftOpenRoute, "GET");
	assert.deepEqual([away.status, away.body.code], [503, "BODY_UNAVAILABLE"]);
	assert.ok(Number(away.headers.get("retry-after")) > 0);
	kite.setOutage(null);
	kite.state.fault = (method, path) =>
		method === "GET" && path === `/mail/${kite.draft.key}` ? { status: 403, code: "AccessDenied" } : null;
	assert.equal((await kite.route(app.draftOpenRoute, "GET")).status, 503);
});
