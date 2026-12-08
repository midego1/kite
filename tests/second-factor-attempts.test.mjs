import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { bundleModules, root } from "./support/modules-bundle.mjs";

/**
 * Wrong second-factor codes at sign-in are limited per account, whatever the client address or login challenge
 * (adapted from Mailflare 420142fa, GHSA-866v), and a login challenge completes only once.
 */
const {
	SqliteDatabase,
	applyMigrations,
	reserveSecondFactorAttempt,
	clearSecondFactorAttempt,
	MAX_FAILED_SECOND_FACTOR_ATTEMPTS,
	createLoginChallenge,
	consumeLoginChallenge,
	getLoginChallengeUserId,
} = await bundleModules("kite-second-factor-attempts-", [
	["SqliteDatabase", "server/runtime/sqlite-database.ts"],
	["applyMigrations", "server/runtime/migrate.ts"],
	[
		"reserveSecondFactorAttempt, clearSecondFactorAttempt, MAX_FAILED_SECOND_FACTOR_ATTEMPTS",
		"src/lib/auth/second-factor-attempts.ts",
	],
	["createLoginChallenge, consumeLoginChallenge, getLoginChallengeUserId", "src/lib/auth/login-challenge.ts"],
]);

async function setup(t) {
	const db = new SqliteDatabase(":memory:");
	t.after(() => db.db.close());
	await applyMigrations(db, join(root, "drizzle/migrations"));
	db.db.exec(`
		INSERT INTO users (id, email, password_hash, name, created_at) VALUES
			('alice', 'alice@example.com', 'hash', 'Alice', 1),
			('bob', 'bob@example.com', 'hash', 'Bob', 1);
	`);
	return { db, env: { DB: db } };
}

const from = (ip) =>
	new Request("https://kite.test/api/auth/mfa/verify", { method: "POST", headers: { "cf-connecting-ip": ip } });

test("an account gets a fixed number of wrong codes across every address", async (t) => {
	const { env } = await setup(t);
	for (let index = 0; index < MAX_FAILED_SECOND_FACTOR_ATTEMPTS; index += 1) {
		assert.ok(await reserveSecondFactorAttempt(env, "alice", from(`203.0.113.${index}`)));
	}
	assert.equal(await reserveSecondFactorAttempt(env, "alice", from("198.51.100.1")), null);
	assert.equal(await reserveSecondFactorAttempt(env, "alice", from("198.51.100.2")), null);
	assert.ok(await reserveSecondFactorAttempt(env, "bob", from("203.0.113.1")), "another account is not affected");
});

test("a correct code does not count against the account", async (t) => {
	const { env, db } = await setup(t);
	for (let index = 0; index < MAX_FAILED_SECOND_FACTOR_ATTEMPTS * 2; index += 1) {
		const attempt = await reserveSecondFactorAttempt(env, "alice", from("203.0.113.1"));
		assert.ok(attempt);
		await clearSecondFactorAttempt(env, attempt);
	}
	assert.equal(db.db.prepare("SELECT count(*) AS n FROM audit_logs").get().n, 0);
});

test("wrong codes older than the window no longer count", async (t) => {
	const { env, db } = await setup(t);
	for (let index = 0; index < MAX_FAILED_SECOND_FACTOR_ATTEMPTS; index += 1) {
		await reserveSecondFactorAttempt(env, "alice", from("203.0.113.1"));
	}
	assert.equal(await reserveSecondFactorAttempt(env, "alice", from("203.0.113.1")), null);
	const hourAgo = Math.floor(Date.now() / 1000) - 3600;
	db.db.prepare("UPDATE audit_logs SET created_at = ?").run(hourAgo);
	assert.ok(await reserveSecondFactorAttempt(env, "alice", from("203.0.113.1")));
});

test("a login challenge is consumed once", async (t) => {
	const { env } = await setup(t);
	const token = await createLoginChallenge(env, "alice");
	assert.equal(await getLoginChallengeUserId(env, token), "alice");
	assert.equal(await consumeLoginChallenge(env, token), true);
	assert.equal(await consumeLoginChallenge(env, token), false);
	assert.equal(await getLoginChallengeUserId(env, token), null);
});
