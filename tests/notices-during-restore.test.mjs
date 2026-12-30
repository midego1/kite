import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { openD1, openSqlite } from "./support/backup-databases.mjs";
import { DAY, HOUR, lib, MINUTE } from "./support/backup-outage.mjs";
import { fixture, LIMIT, RESTORE_JOB, restoreHalfway, restoreUntil, spoil } from "./support/backup-server.mjs";

/**
 * What Resend and SES say about mail they hold, while the database that knows their secrets is restored. A real notice
 * is kept and its mail delivered once; anything else gets the answer it gets at any other time.
 */
const base64 = (text) => Buffer.from(text).toString("base64");
const SECRET = base64("the secret of the hook");
const TOKEN = "a-token-of-the-subscription";
const TOPIC = "arn:aws:sns:eu-west-1:1:mailflare-inbound";
const mime = (id) =>
	`From: Sam <sam@outside.test>\r\nTo: alex@example.com\r\nSubject: Mail ${id}\r\nMessage-ID: <${id}@outside.test>\r\n\r\nHello\r\n`;

/** An install that receives through the providers in `set`, with a key to encrypt their secrets unless `key` is null. */
async function install(t, open, { set = ["resend", "ses"], key = "an invented key of enough characters" } = {}) {
	const kite = await fixture(t, open, { mails: 1 });
	if (key) kite.env.APP_ENCRYPTION_KEY = key;
	await kite.run("INSERT OR IGNORE INTO app_settings (id, updated_at) VALUES ('default', 1)");
	await kite.run("DELETE FROM audit_logs");
	const receiving = { region: "eu-west-1", accountId: "1", bucket: "bucket-1", topicArn: TOPIC, ruleSet: "r" };
	const settings = {
		resend_webhook_secret: set.includes("resend") ? `whsec_${SECRET}` : null,
		resend_api_key: set.includes("resend") ? "re_test" : null,
		ses_receiving: set.includes("ses") ? JSON.stringify({ ...receiving, token: TOKEN }) : null,
		aws_config: JSON.stringify({ region: "eu-west-1", accessKeyId: "id", secretAccessKey: "made up" }),
	};
	kite.settings = async (values) => {
		for (const [name, value] of Object.entries(values))
			await kite.run(`UPDATE app_settings SET ${name} = ?`, value && (await lib.sealSetting(kite.env, value)));
	};
	await kite.settings(settings);
	await kite.run("UPDATE domains SET receiving_provider = ?", set[0] ?? "cloudflare");
	const previous = globalThis.__kiteNodeEnv;
	globalThis.__kiteNodeEnv = kite.env;
	t.after(() => (globalThis.__kiteNodeEnv = previous));
	t.mock.method(globalThis, "fetch", async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : input);
		const [, id] = /\/(?:raw-|inbound\/)([\w-]+)$/.exec(url.pathname) ?? [];
		if (id) return new Response((init?.method ?? "GET") === "GET" ? mime(id) : null);
		if (url.hostname !== "api.resend.com") return new Response(null);
		const email = url.pathname.split("/").pop();
		const raw = { download_url: `https://files.resend.test/raw-${email}` };
		return Response.json({ id: email, from: "sam@outside.test", to: ["alex@example.com"], raw });
	});
	return kite;
}

const event = (id) => JSON.stringify({ type: "email.received", data: { email_id: id } });
async function post(route, url, body, headers = {}) {
	const response = await route.POST(new Request(`https://kite.test${url}`, { method: "POST", body, headers }));
	return [response.status, await response.json()];
}
function resend(id, { secret = SECRET, body = event(id), at = Date.now(), from = "192.0.2.1", drop } = {}) {
	const timestamp = String(Math.floor(at / 1000));
	const signature = createHmac("sha256", Buffer.from(secret, "base64")).update(`${id}.${timestamp}.${body}`);
	const headers = {
		"svix-id": id,
		"svix-timestamp": timestamp,
		"svix-signature": `v1,${signature.digest("base64")}`,
		"cf-connecting-ip": from,
	};
	if (drop) delete headers[drop];
	return post(lib.resendRoute, "/api/inbound/resend", body, headers);
}
function sesBody(id) {
	const mail = { source: "sam@outside.test", messageId: id, commonHeaders: {}, headers: [] };
	const action = { type: "S3", bucketName: "bucket-1", objectKey: `inbound/${id}` };
	const Message = JSON.stringify({
		notificationType: "Received",
		mail,
		receipt: { recipients: ["alex@example.com"], action },
	});
	return JSON.stringify({ Type: "Notification", TopicArn: TOPIC, Message });
}
const ses = (id, { token = TOKEN, body = sesBody(id), from = "192.0.2.1" } = {}) =>
	post(lib.sesRoute, `/api/inbound/ses?token=${token}`, body, { "cf-connecting-ip": from });

const FORGED = { secret: base64("made up") };
const HELD = [200, { received: true }];
const LATER = [503, { error: "Try again later" }];
const held = (kite) => kite.queue.filter(({ body }) => body.kind === "inbound.provider_notice").map(({ body }) => body);
const places = (kite) => kite.keys("system/held-notices/");
const audits = async (kite, action) =>
	(await kite.DB.prepare("SELECT metadata FROM audit_logs WHERE action = ?").bind(action).all()).results.map((row) =>
		JSON.parse(row.metadata),
	);
const jobOf = async (kite) => (await lib.readRestoreJob(kite.env.BUCKET)).job;
const jobText = async (kite) => (await kite.files.get(RESTORE_JOB)).text();
const change = async (kite, patch) => kite.files.put(RESTORE_JOB, JSON.stringify({ ...(await jobOf(kite)), ...patch }));
async function arrivedOnce(kite, ...ids) {
	for (const id of ids) {
		const rows = await kite.DB.prepare("SELECT 1 FROM messages WHERE provider_message_id LIKE ?")
			.bind(`%${id}@%`)
			.all();
		assert.equal(rows.results.length, 1, `${rows.results.length} of ${id}`);
	}
	assert.deepEqual(kite.dropped, []);
	assert.deepEqual(await audits(kite, "email.receive_given_up"), []);
	assert.deepEqual(await places(kite), []);
}
const emptied = (kite, id) =>
	restoreUntil(kite, id, async () => !(await kite.DB.prepare("SELECT 1 FROM app_settings").first()));
/** Everything of the restore, before any notice. */
const finishRestore = async (kite) => {
	for (;;) {
		const next = kite.queue.findIndex(({ body }) => body.kind === "backup.restore");
		if (next < 0) return;
		await kite.handle(kite.queue.splice(next, 1)[0].body);
	}
};
const finish = (kite) => kite.work({ end: Date.now() + 2 * HOUR });
/** A restore that stops half way, as its safety backup cannot be read for now. Answers what mends that. */
async function standHalf(kite, id) {
	await restoreHalfway(kite, id);
	const { safety } = await jobOf(kite);
	const good = await (await kite.files.get(safety.r2Key)).text();
	await kite.files.put(safety.r2Key, "x".repeat(good.length));
	await spoil(kite, id);
	await kite.work({ end: Date.now() + 2 * HOUR });
	assert.equal((await jobOf(kite)).needsRecovery, true);
	return () => kite.files.put(safety.r2Key, good);
}

for (const [runtime, open] of [
	["node", openSqlite],
	["D1", openD1],
]) {
	test(`only the provider's own notices are held during a restore (${runtime})`, LIMIT, async (t) => {
		const kite = await install(t, open);
		const wrong = [
			() => resend("r1", FORGED),
			() => resend("r1", { ...FORGED, body: "{" }),
			() => resend("r1", { drop: "svix-signature" }),
			() => resend("r1", { at: Date.now() - 10 * MINUTE }),
			() => resend("r1", { body: "{" }),
			() => resend("r1", { body: JSON.stringify({ type: "email.sent", data: { email_id: "r1" } }) }),
			() => ses("s1", { token: "another" }),
			() => ses("s1", { token: "another", body: "{" }),
			() => ses("s1", { body: "{" }),
		];
		const answers = async () => {
			const found = [];
			for (const send of wrong) found.push(await send());
			return found;
		};
		const usual = await answers();
		assert.deepEqual(
			usual.map(([status]) => status),
			[401, 401, 401, 401, 400, 200, 403, 403, 400],
		);
		const id = await kite.backUp();
		await emptied(kite, id);
		assert.deepEqual(await answers(), usual, "nobody can tell that a restore runs");
		assert.deepEqual(held(kite), []);
		assert.deepEqual(await resend("r1"), HELD);
		await kite.run("DELETE FROM app_settings");
		assert.equal(held(kite).length, 1);
		await finish(kite);
		await arrivedOnce(kite, "r1");
	});

	test(`a provider that is not set up gets nothing held (${runtime})`, LIMIT, async (t) => {
		const kite = await install(t, open, { set: [] });
		const usual = [await resend("r1"), await ses("s1")];
		assert.deepEqual(
			usual.map(([status]) => status),
			[503, 403],
		);
		const id = await kite.backUp();
		await emptied(kite, id);
		assert.deepEqual([await resend("r1"), await ses("s1")], usual);
		assert.deepEqual(held(kite), []);
		// Set up while the restore stands half done: the tables say more than what was noted.
		await change(kite, { status: "failed", needsRecovery: true });
		await kite.run("INSERT OR IGNORE INTO app_settings (id, updated_at) VALUES ('default', 1)");
		await kite.settings({ resend_webhook_secret: `whsec_${SECRET}` });
		assert.deepEqual(await resend("r1"), HELD);
	});

	test(
		`above the limit the provider is asked to try again, and the mail arrives once (${runtime})`,
		LIMIT,
		async (t) => {
			// Without a key the secret is not written down, so nothing proves a notice of Resend.
			const kite = await install(t, open, { key: null });
			const id = await kite.backUp();
			await emptied(kite, id);
			assert.deepEqual((await jobOf(kite)).receiving.resend, { setUp: true });
			assert.ok(!(await jobText(kite)).includes(SECRET));
			assert.ok(!(await jobText(kite)).includes(TOKEN));
			assert.deepEqual(await resend("forged", FORGED), HELD);
			assert.equal((await resend("old", { ...FORGED, at: Date.now() - 10 * MINUTE }))[0], 401);
			assert.equal((await resend("bad", { ...FORGED, body: "{" }))[0], 401);
			const [first] = await places(kite);
			const folder = first.slice(0, first.lastIndexOf("/"));
			for (let place = 0; place < 1000; place++) await kite.files.put(`${folder}/${place}`, "held");
			assert.deepEqual(await resend("real"), LATER);
			// SES's token proves its notices, so they need no place.
			await kite.run("UPDATE domains SET receiving_provider = 'ses'");
			assert.deepEqual(await ses("s1"), HELD);
			assert.equal(held(kite).length, 2);
			// The storage does not answer, so nobody can count.
			await kite.files.delete(await places(kite));
			kite.on.put = async (key) => {
				if (key.startsWith("system/held")) throw new Error("no answer");
			};
			assert.deepEqual(await resend("real"), LATER);
			kite.on.put = undefined;
			// The queue does not take it: its place is free again.
			kite.on.send = async () => {
				throw new Error("no answer");
			};
			await assert.rejects(resend("real"));
			assert.deepEqual(await places(kite), []);
			kite.on.send = undefined;
			assert.deepEqual(await resend("real"), HELD);
			await finish(kite);
			await arrivedOnce(kite, "real");
			assert.deepEqual(await audits(kite, "email.provider_notice_refused"), [
				{ provider: "resend", reason: "Invalid signature" },
			]);
		},
	);

	test(`a restore that an older release began holds what may be real (${runtime})`, LIMIT, async (t) => {
		const kite = await install(t, open, { set: ["ses"] });
		const id = await kite.backUp();
		await emptied(kite, id);
		await change(kite, { receiving: undefined });
		assert.equal((await ses("s1", { body: "{}" }))[0], 403);
		assert.deepEqual(await ses("s1"), HELD);
		assert.deepEqual(await ses("s2", { token: "another" }), HELD);
		assert.deepEqual(await resend("r1", FORGED), HELD);
		assert.equal((await places(kite)).length, 3);
		await finish(kite);
		// Six days in which somebody could still set Resend up.
		await kite.work({ end: Date.now() + 7 * DAY });
		assert.deepEqual(
			kite.dropped.splice(0).map(({ provider }) => provider),
			["resend"],
		);
		await arrivedOnce(kite, "s1");
		assert.deepEqual(
			(await audits(kite, "email.provider_notice_refused")).map(({ provider }) => provider),
			["ses", "resend"],
		);
	});

	test(`the encrypted secret is there until a half done restore is put right (${runtime})`, LIMIT, async (t) => {
		const kite = await install(t, open);
		const { resend_webhook_secret: sealed } = await kite.DB.prepare("SELECT * FROM app_settings").first();
		assert.match(sealed, /^enc:v1:/);
		const id = await kite.backUp();
		const mend = await standHalf(kite, id);
		await kite.run("DELETE FROM app_settings");
		assert.equal((await jobOf(kite)).receiving.resend.sealedSecret, sealed);
		const { restore } = await lib.getBackupHealth(kite.env);
		assert.equal(restore.needsRecovery, true);
		assert.ok(!/enc:v1|receiving|tokenHash/.test(JSON.stringify(restore)), "the page is told of the secret");
		assert.deepEqual(await resend("r1"), HELD);
		assert.equal((await resend("r2", FORGED))[0], 401);
		await mend();
		assert.ok(await lib.startSafetyRecovery(kite.env, "owner"));
		assert.equal((await jobOf(kite)).receiving.resend.sealedSecret, sealed, "the tables are empty now");
		assert.deepEqual(await resend("r3"), HELD);
		await finish(kite);
		assert.equal((await jobOf(kite)).status, "completed");
		assert.ok(!(await jobText(kite)).includes("enc:v1"));
		await arrivedOnce(kite, "r1", "r3");
	});

	test(`a proven notice counts when the restored data has another secret (${runtime})`, LIMIT, async (t) => {
		const kite = await install(t, open, { set: ["resend"] });
		await kite.settings({ resend_webhook_secret: `whsec_${base64("an older hook")}` });
		const older = await kite.backUp();
		await kite.settings({ resend_webhook_secret: `whsec_${SECRET}` });
		await emptied(kite, older);
		assert.deepEqual(await resend("r1"), HELD);
		await finish(kite);
		await arrivedOnce(kite, "r1");
		assert.deepEqual(await audits(kite, "email.provider_notice_refused"), []);
	});

	test(`a domain says so when a restore begins while it is deleted (${runtime})`, LIMIT, async (t) => {
		const kite = await install(t, open, { set: [] });
		const id = await kite.backUp();
		let started = false;
		kite.on.read = async (sql) => {
			if (started || !/^select "id" from "mailboxes"/i.test(sql)) return;
			started = true;
			await restoreHalfway(kite, id);
		};
		await assert.rejects(lib.removeDomainForUser(kite.env, "owner", "domain-1"), { message: /began meanwhile/ });
		assert.ok(started);
	});

	test(`a domain is not deleted while the database is restored (${runtime})`, LIMIT, async (t) => {
		const kite = await install(t, open, { set: [] });
		const id = await kite.backUp();
		const refused = { message: /being restored, so nothing was deleted/ };
		const mend = await standHalf(kite, id);
		await assert.rejects(lib.removeDomainForUser(kite.env, "owner", "domain-1"), refused);
		await mend();
		await lib.startSafetyRecovery(kite.env, "owner");
		await assert.rejects(lib.removeDomainForUser(kite.env, "owner", "domain-1"), refused);
		await finish(kite);
		assert.equal((await lib.removeDomainForUser(kite.env, "owner", "domain-1")).completed, true);
	});
}

test("a secret that cannot be opened leaves the limit", LIMIT, async (t) => {
	const kite = await install(t, openSqlite, { set: ["resend"] });
	const id = await kite.backUp();
	await emptied(kite, id);
	const { receiving } = await jobOf(kite);
	for (const sealedSecret of ["enc:v1:damaged", `${receiving.resend.sealedSecret.slice(0, -4)}AAAA`]) {
		await change(kite, { receiving: { ...receiving, resend: { setUp: true, sealedSecret } } });
		assert.deepEqual(await resend("r1"), HELD);
	}
	kite.env.APP_ENCRYPTION_KEY = "another key of enough characters";
	await change(kite, { receiving });
	assert.deepEqual(await resend("r1"), HELD);
	assert.equal((await places(kite)).length, 3);
});

test("what was noted at the start stays when it cannot be read again", LIMIT, async (t) => {
	const kite = await install(t, openSqlite);
	const id = await kite.backUp();
	let reads = 0;
	kite.on.read = async (sql) => {
		if (/^select "resend_webhook_secret" from/i.test(sql) && ++reads === 2) throw new Error("no answer");
	};
	await emptied(kite, id);
	kite.on.read = undefined;
	assert.equal(reads, 2);
	const { receiving } = await jobOf(kite);
	assert.match(receiving.resend.sealedSecret, /^enc:v1:/);
	assert.ok(receiving.ses.tokenHash);
});

test("a refused notice is tried again until its row is written", LIMIT, async (t) => {
	const kite = await install(t, openSqlite, { key: null });
	const id = await kite.backUp();
	await emptied(kite, id);
	assert.deepEqual(await resend("forged", FORGED), HELD);
	await finishRestore(kite);
	await kite.run("CREATE TRIGGER keep BEFORE INSERT ON audit_logs BEGIN SELECT RAISE(ABORT, 'no room'); END");
	await kite.work({ end: Date.now() + 10 * MINUTE });
	assert.equal(held(kite).length, 1);
	assert.equal((await places(kite)).length, 1);
	await kite.run("DROP TRIGGER keep");
	await finish(kite);
	assert.equal((await audits(kite, "email.provider_notice_refused")).length, 1);
	assert.deepEqual([held(kite), await places(kite)], [[], []]);
});

test("the places are never more than there are, whoever asks at once", LIMIT, async (t) => {
	const kite = await install(t, openSqlite);
	const ask = async (count, address) =>
		(await Promise.all(Array.from({ length: count }, (_, at) => lib.takePlace(kite.env, "rst", address(at))))).filter(
			Boolean,
		);
	const one = await ask(400, () => "192.0.2.1");
	assert.equal(new Set(one).size, one.length);
	assert.ok(one.length > 200 && one.length <= 250, `${one.length} for one address`);
	const all = [...one, ...(await ask(3000, (at) => `198.51.100.${at}`))];
	assert.equal(new Set(all).size, all.length);
	assert.ok(all.length > 900 && all.length <= 1000, `${all.length} in all`);
	await lib.leavePlace(kite.env, one[0]);
	assert.equal((await places(kite)).length, all.length - 1);
});

test("a place that could not be given back is cleared once its restore ended", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite, { mails: 1 });
	const id = await kite.backUp();
	await kite.files.put("system/held-notices-of-another-kind", "kept");
	await restoreHalfway(kite, id);
	const { job } = await lib.readRestoreJob(kite.env.BUCKET);
	const old = await lib.takePlace(kite.env, "earlier", "192.0.2.1");
	const current = await lib.takePlace(kite.env, job.id, "192.0.2.1");
	kite.on.delete = () => {
		throw new Error("The storage does not answer");
	};
	await lib.leavePlace(kite.env, current);
	kite.on.delete = undefined;
	assert.deepEqual((await places(kite)).sort(), [current, old].sort());
	assert.equal(await lib.sweepHeldPlaces(kite.env), 1);
	assert.deepEqual(await places(kite), [current], "those of a restore under way still count");
	await kite.work({ end: Date.now() + 2 * HOUR });
	assert.equal(await lib.sweepHeldPlaces(kite.env), 1);
	assert.deepEqual(await places(kite), []);
	assert.ok(await kite.files.head("system/held-notices-of-another-kind"));
	assert.equal(await lib.sweepHeldPlaces(kite.env), 0);
});

test("the places of a restore that begins during the clean-up stay", LIMIT, async (t) => {
	const kite = await fixture(t, openSqlite, { mails: 1 });
	const id = await kite.backUp();
	await lib.takePlace(kite.env, "earlier", "192.0.2.1");
	let place;
	kite.on.get = async (key) => {
		if (key !== RESTORE_JOB || place) return;
		place = "begins";
		await restoreHalfway(kite, id);
		place = await lib.takePlace(kite.env, (await lib.readRestoreJob(kite.env.BUCKET)).job.id, "192.0.2.1");
	};
	await lib.sweepHeldPlaces(kite.env);
	assert.deepEqual(await places(kite), [place]);
});
