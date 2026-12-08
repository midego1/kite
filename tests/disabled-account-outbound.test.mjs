import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { bundleModules, root } from "./support/modules-bundle.mjs";

/**
 * A disabled or deleted account keeps receiving mail, but nothing leaves for an outside address on its
 * behalf: no account forwarding and no webhook calls (adapted from Mailflare abdec09c, GHSA-rg7w-93gf-m7vg).
 */
const {
	SqliteDatabase,
	applyMigrations,
	getAccountForwardingDestination,
	dispatchWebhooks,
	processWebhookRetry,
	runDelivery,
} = await bundleModules("kite-disabled-account-outbound-", [
	["SqliteDatabase", "server/runtime/sqlite-database.ts"],
	["applyMigrations", "server/runtime/migrate.ts"],
	["getAccountForwardingDestination", "src/lib/email/account-forwarding.ts"],
	["dispatchWebhooks, processWebhookRetry, runDelivery", "src/lib/email/webhooks.ts"],
]);

const previousEnv = globalThis.__kiteNodeEnv;
const realFetch = globalThis.fetch;
test.after(() => {
	globalThis.__kiteNodeEnv = previousEnv;
	globalThis.fetch = realFetch;
});

const HOOK_URL = "https://hooks.kite-validation.invalid/sink";
const EVENT = { messageId: "m1", from: "a@example.net", to: "a@example.com", subject: "Hi" };

async function setup(t, { status = 200 } = {}) {
	const db = new SqliteDatabase(":memory:");
	t.after(() => db.db.close());
	await applyMigrations(db, join(root, "drizzle/migrations"));
	db.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, forwarding_email, created_at) VALUES
			('owner', 'owner@example.com', 'hash', 'Owner', 'admin', 'elsewhere@outside.test', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('domain-1', 'owner', 'example.com', 'zone-1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mailbox-a', 'owner', 'domain-1', 'a', 1);
	`);
	db.db
		.prepare(
			"INSERT INTO webhooks (id, user_id, url, secret, events, enabled, max_attempts, created_at) VALUES ('wh1', 'owner', ?, 'whsec_test', ?, 1, 3, 1)",
		)
		.run(HOOK_URL, JSON.stringify(["message.inbound"]));
	const queued = [];
	const env = { DB: db, OUTBOUND_QUEUE: { send: async (message) => void queued.push(message) } };
	globalThis.__kiteNodeEnv = env;
	const calls = [];
	globalThis.fetch = async (url) => {
		calls.push(String(url));
		return new Response("ok", { status });
	};
	t.after(() => {
		globalThis.fetch = realFetch;
	});
	const deliveries = () => db.db.prepare("SELECT * FROM webhook_deliveries ORDER BY created_at, rowid").all();
	const disable = () => db.db.exec("UPDATE users SET disabled = 1 WHERE id = 'owner'");
	return { db, env, queued, calls, deliveries, disable };
}

test("account forwarding stops once the account is disabled", async (t) => {
	const { env, disable } = await setup(t);
	assert.equal(await getAccountForwardingDestination(env, "a@example.com"), "elsewhere@outside.test");
	disable();
	assert.equal(await getAccountForwardingDestination(env, "a@example.com"), null);
});

test("a disabled account's webhooks are not called and record no delivery", async (t) => {
	const { env, calls, deliveries, disable } = await setup(t);
	await dispatchWebhooks(env, "owner", "message.inbound", EVENT);
	assert.equal(calls.length, 1);
	disable();
	await dispatchWebhooks(env, "owner", "message.inbound", EVENT);
	assert.equal(calls.length, 1);
	assert.equal(deliveries().length, 1);
});

test("a retry queued before the account was disabled is dropped, also when retried by hand", async (t) => {
	const { env, calls, queued, deliveries, disable } = await setup(t, { status: 500 });
	await dispatchWebhooks(env, "owner", "message.inbound", EVENT);
	assert.equal(calls.length, 1);
	assert.equal(queued.length, 1);
	disable();
	await processWebhookRetry(env, queued[0]);
	assert.equal(calls.length, 1, "the endpoint is not called for a disabled account");
	const [dropped] = deliveries();
	assert.equal(dropped.status, "failed");
	assert.equal(dropped.error, "Account is disabled");
	assert.equal(dropped.next_retry_at, null);
	assert.equal(queued.length, 1, "no further retry is scheduled");
	assert.deepEqual(await runDelivery(env, dropped.id, { userId: "owner" }), { status: "failed" });
	assert.equal(calls.length, 1);
});

test("a retry queued before the webhook was switched off stops, but a manual retry still sends", async (t) => {
	const { db, env, calls, queued, deliveries } = await setup(t, { status: 500 });
	await dispatchWebhooks(env, "owner", "message.inbound", EVENT);
	db.db.exec("UPDATE webhooks SET enabled = 0 WHERE id = 'wh1'");
	await processWebhookRetry(env, queued[0]);
	assert.equal(calls.length, 1);
	assert.equal(deliveries()[0].error, "Webhook is disabled");
	await runDelivery(env, deliveries()[0].id, { userId: "owner" });
	assert.equal(calls.length, 2);
});

test("a deleted account forwards nothing", async (t) => {
	const { db, env } = await setup(t);
	db.db.exec("PRAGMA foreign_keys = OFF; DELETE FROM users WHERE id = 'owner';");
	assert.equal(await getAccountForwardingDestination(env, "a@example.com"), null);
});
