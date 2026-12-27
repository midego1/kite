import assert from "node:assert/strict";
import test from "node:test";
import { app, HOUR, MINUTE, outageFixture, receive, SECOND, waitingSend } from "./support/storage-outage.mjs";

/**
 * A store that is half away: lookups work, reads fail. Work that can wait goes on waiting, whatever the reads fail
 * with; only an answer about the object itself (archived, its key disabled) ends it. All but the last group also pass on
 * the version before `ObjectRefusedError` existed.
 */
const FAILURES = [
	["500", { status: 500, code: "InternalError" }],
	["502", { status: 502, code: "BadGateway" }],
	["504", { status: 504, code: "GatewayTimeout" }],
	["403", { status: 403, code: "AccessDenied" }],
	["connection lost", "network"],
];
const R2_FAILURES = [
	"get: We encountered an internal error. Please try again. (10001)",
	"Network connection lost.",
	"get: Unspecified error (0)",
];
const RUNTIMES = ["node", "cloudflare"];
const readsFail = (failure) => (method) => (method === "GET" ? failure : null);

/** The same numbers in every run. */
function chance(seed) {
	let state = seed;
	return () => {
		state = (state * 1664525 + 1013904223) % 2 ** 32;
		return state / 2 ** 32;
	};
}

const subjects = (kite) => kite.state.sent.map((mail) => mail.subject).sort();

for (const runtime of RUNTIMES) {
	for (const [name, failure] of FAILURES) {
		test(`a waiting mail goes out after reads failed for 20 minutes (${runtime}, ${name})`, async (t) => {
			const kite = await outageFixture(t, { runtime });
			const send = await waitingSend(kite);
			kite.state.fault = readsFail(failure);
			await kite.advance(20 * MINUTE);
			assert.equal(send.job().status, "queued", send.job().error);
			kite.state.fault = null;
			await kite.advance(HOUR);
			assert.equal(send.message(), "sent");
			assert.deepEqual(subjects(kite), ["Later"]);
			assert.equal(kite.state.sent[0].attachments.length, 1);
		});
	}

	test(`a request to the assistant is answered after reads failed for 20 minutes (${runtime})`, async (t) => {
		for (const [name, failure] of FAILURES)
			await t.test(name, async (t) => {
				const kite = await outageFixture(t, { runtime });
				await receive(kite, { to: "assistant@example.com", from: "owner@example.com" });
				await kite.consume(kite.take(kite.waiting[0]));
				assert.equal(kite.all("SELECT status FROM assistant_email_requests")[0].status, "queued");
				kite.state.fault = readsFail(failure);
				await kite.advance(20 * MINUTE);
				assert.equal(kite.state.sent.length, 0);
				assert.equal(kite.state.objects.size, 1, "its message is kept");
				kite.state.fault = null;
				await kite.advance(HOUR);
				assert.equal(kite.all("SELECT status FROM assistant_email_requests")[0].status, "answered");
				assert.equal(kite.state.sent.length, 1);
				assert.equal(kite.state.asked, 1);
			});
	});

	test(`received mail is delivered once after reads failed for 20 minutes (${runtime})`, async (t) => {
		for (const [name, failure] of FAILURES)
			await t.test(name, async (t) => {
				const kite = await outageFixture(t, { runtime });
				await receive(kite);
				kite.state.fault = readsFail(failure);
				await kite.advance(20 * MINUTE);
				assert.equal(kite.all("SELECT id FROM messages").length, 0);
				kite.state.fault = null;
				await kite.advance(HOUR);
				assert.equal(kite.all("SELECT id FROM messages").length, 1);
			});
	});
}

test("mail delivered again waits while its earlier copy cannot be read, and is then known as a repeat", async (t) => {
	const kite = await outageFixture(t, { runtime: "cloudflare" });
	await receive(kite);
	await kite.consume(kite.take(kite.waiting[0]));
	const [{ key }] = kite.all("SELECT raw_r2_key AS key FROM messages");
	kite.objects.refuse(key, { status: 403, code: "AccessDenied" });
	await receive(kite);
	await kite.advance(20 * MINUTE);
	assert.equal(kite.all("SELECT id FROM messages").length, 1);
	kite.state.refused.clear();
	await kite.advance(HOUR);
	assert.equal(kite.all("SELECT id FROM messages").length, 1);
});

for (const message of R2_FAILURES)
	test(`a waiting mail goes out after the default R2 bucket failed reads: ${message}`, async (t) => {
		const kite = await outageFixture(t, { runtime: "cloudflare" });
		kite.database.db.exec("DELETE FROM storage_routes");
		app.clearStorageConfigCache();
		const send = await waitingSend(kite);
		const mock = t.mock.method(kite.raw.BUCKET, "get", async () => {
			throw new Error(message);
		});
		await kite.advance(20 * MINUTE);
		assert.equal(send.job().status, "queued", send.job().error);
		mock.mock.restore();
		await kite.advance(HOUR);
		assert.equal(send.message(), "sent");
		assert.equal(kite.state.sent.length, 1);
	});

for (const [share, name, failure] of [
	[0.5, "500", FAILURES[0][1]],
	[0.5, "connection lost", "network"],
	[0.25, "500", FAILURES[0][1]],
	[0.1, "connection lost", "network"],
])
	test(`40 waiting mails all go out once while ${share * 100}% of the requests fail by chance (${name})`, async (t) => {
		const kite = await outageFixture(t, { runtime: "cloudflare" });
		const sends = [];
		for (let index = 0; index < 40; index++)
			sends.push(await waitingSend(kite, { subject: `Mail ${String(index).padStart(2, "0")}` }));
		const next = chance(7);
		kite.state.fault = () => (next() < share ? failure : null);
		await kite.advance(3 * HOUR);
		assert.deepEqual(sends.map((send) => send.job().error).filter(Boolean), []);
		assert.ok(sends.every((send) => send.message() === "sent"));
		assert.equal(new Set(subjects(kite)).size, 40);
		assert.equal(kite.state.sent.length, 40);
	});

for (const [name, refusal, ends] of [
	["archived", { status: 403, code: "InvalidObjectState" }, true],
	["key disabled", { status: 400, code: "KMS.DisabledException" }, true],
	["key store busy", { status: 400, code: "KMS.ThrottlingException" }, false],
])
	test(`${ends ? "an answer about the file itself ends a waiting mail" : "a busy key store does not"} (${name})`, async (t) => {
		const kite = await outageFixture(t, { runtime: "cloudflare" });
		const send = await waitingSend(kite);
		kite.state.fault = readsFail(refusal);
		await kite.advance(MINUTE + SECOND);
		assert.equal(send.job().status, ends ? "failed" : "queued");
		if (ends) assert.match(send.job().error, /does not hand over this file/);
	});
