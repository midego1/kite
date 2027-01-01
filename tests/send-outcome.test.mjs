import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { root } from "./support/modules-bundle.mjs";

/**
 * What `/api/send` says about a send that failed: `notSent` only where it is certain that nobody has the message, since
 * the composer invites to send it again then. The real `sendEmail` on a migrated database, with providers that fail.
 */
const directory = makeBundleDirectory("kite-send-outcome-");
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { Mailer } from "./server/runtime/mailer.ts";
			export { sendEmail } from "./src/lib/email/send.ts";
			export { noteFailedDelivery, surelyNotSent } from "./src/lib/email/send-outcome.ts";
			export { SubmissionError } from "./src/lib/external-accounts/submit.ts";
			export { AwsError } from "./src/lib/aws/client.ts";
			export { certainlyNotSent, sendFailure } from "./src/app/api/send/failure.ts";
			export { StorageOutOfReachError } from "./src/lib/storage/out-of-reach.ts";
			export { storedFileRefusal } from "./src/lib/email/missing-attachment.ts";
		`,
		resolveDir: root,
		sourcefile: "send-outcome-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	sourcemap: "inline",
	absWorkingDir: root,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts", "next/server": "next/server.js" },
	logLevel: "silent",
});
const kite = await import(pathToFileURL(join(directory, "entry.mjs")).href);

/** Sends, and answers what the route would about the failure. */
async function send(t, { provider = "cloudflare", EMAIL = {}, OUTBOUND_QUEUE = {}, message = {} } = {}) {
	const database = new kite.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await kite.applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at)
			VALUES ('admin', 'owner@one.test', 'hash', 'Owner', 'admin', 1, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, sending_enabled, created_at)
			VALUES ('one', 'admin', 'one.test', 'zone', 'active', '${provider}', 1, 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb', 'admin', 'one', 'owner', 1);
	`);
	const env = {
		DB: database,
		BUCKET: { get: async () => null, put: async () => undefined, delete: async () => undefined },
		EMAIL,
		OUTBOUND_QUEUE,
		RESEND_API_KEY: "re_test",
		KITE_RUNTIME: "node",
	};
	const input = { userId: "admin", from: "owner@one.test", mailboxId: "mb", to: "a@x.test", subject: "Hi", text: "Hi" };
	let failure;
	await assert.rejects(kite.sendEmail(env, { ...input, ...message }), (error) => {
		failure = error;
		return true;
	});
	const answer = kite.sendFailure(failure, false);
	return { status: answer.status, ...(await answer.json()) };
}

const failing = (properties, message = "No") => ({
	send: async () => {
		throw Object.assign(new Error(message), properties);
	},
});

for (const [what, properties, notSent] of [
	["Cloudflare does not send for the domain", { code: "E_SENDER_DOMAIN_NOT_AVAILABLE" }, true],
	["Cloudflare's daily limit is reached", { code: "E_DAILY_LIMIT_EXCEEDED" }, true],
	["Cloudflare could not deliver to somebody", { code: "E_DELIVERY_FAILED" }, false],
	["Cloudflare fails itself", { code: "E_INTERNAL_SERVER_ERROR" }, false],
	["the connection to the provider is lost", {}, false],
	["an SMTP server refuses the message", { code: "EMESSAGE", responseCode: 554 }, true],
	["an SMTP server says nothing more", { code: "ETIMEDOUT", command: "DATA" }, false],
	["an SMTP server closes the connection", { code: "ESOCKET", command: "CONN" }, false],
])
	test(`${what}: ${notSent ? "certainly not sent" : "not known"}, with its reason`, async (t) => {
		const answer = await send(t, { EMAIL: failing(properties) });
		assert.deepEqual(answer, { status: 500, error: "No", notSent });
	});

for (const [status, notSent] of [
	[403, true],
	[422, true],
	[408, false],
	[409, false],
	[500, false],
	[503, false],
])
	test(`Resend, and Cloudflare over HTTP, answer ${status}: ${notSent ? "certainly not sent" : "not known"}`, async (t) => {
		const fetchBefore = globalThis.fetch;
		t.after(() => (globalThis.fetch = fetchBefore));
		globalThis.fetch = async () => Response.json({ message: "No" }, { status });
		assert.equal((await send(t, { provider: "resend" })).notSent, notSent);
		const EMAIL = new kite.Mailer({ kind: "cloudflare", accountId: "account", token: "token" });
		assert.equal((await send(t, { EMAIL })).notSent, notSent);
	});

test("no provider is set up, for the domain or the server: certainly not sent", async (t) => {
	const none = await send(t, { provider: "none" });
	assert.match(none.error, /Sending is not set up for one\.test/);
	assert.equal(none.notSent, true);
	assert.equal((await send(t, { EMAIL: new kite.Mailer({ kind: "none" }) })).notSent, true);
});

test("a message to be sent later that the queue did not confirm: not known", async (t) => {
	const message = { scheduledAt: new Date(Date.now() + 60_000) };
	assert.equal((await send(t, { OUTBOUND_QUEUE: failing({}), message })).notSent, false);
});

test("a connected account and SES: known unless the connection was lost after the message went out", () => {
	const known = (error) => {
		kite.noteFailedDelivery(error);
		return kite.surelyNotSent(error);
	};
	assert.equal(known(new kite.SubmissionError("550 No", "fail")), true);
	assert.equal(known(new kite.SubmissionError("Delivery unknown", "fail", true)), false);
	assert.equal(known(new kite.AwsError("Not verified", 400, "MessageRejected")), true);
	assert.equal(known(new kite.AwsError("Internal", 500, "InternalFailure")), false);
	assert.equal(kite.surelyNotSent("a thrown string"), false);
});

test("something that fails after the send had worked is never taken for not sent", async () => {
	assert.equal((await kite.sendFailure(new Error("Database is busy"), true).json()).notSent, false);
});

test("a file of the draft that cannot be read stops the send before it starts, and the answer says so", async () => {
	const answer = await kite.certainlyNotSent(kite.storedFileRefusal(new kite.StorageOutOfReachError()));
	assert.equal(answer.status, 503);
	assert.ok(answer.headers.get("Retry-After"));
	const { code, notSent, error } = await answer.json();
	assert.deepEqual([code, notSent], ["STORAGE_OUT_OF_REACH", true]);
	assert.match(error, /storage/);
});
