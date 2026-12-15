import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

/**
 * POST /api/auth/mfa/verify stops wrong second-factor codes per account (adapted from Mailflare 420142fa,
 * GHSA-866v): every request comes from another address and a fresh login challenge, so only the account limit
 * can refuse it, with 429 and Retry-After, and from then on the right code is refused too.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = makeBundleDirectory("kite-mfa-verify-route-");
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { createLoginChallenge } from "./src/lib/auth/login-challenge.ts";
			export { MAX_FAILED_SECOND_FACTOR_ATTEMPTS, SECOND_FACTOR_WINDOW_SECONDS } from "./src/lib/auth/second-factor-attempts.ts";
			export { hotp, matchTotpStep, totp, totpCounter } from "./src/lib/auth/totp.ts";
			export { POST as verify } from "./src/app/api/auth/mfa/verify/route.ts";
		`,
		resolveDir: root,
		sourcefile: "mfa-verify-route-test-entry.ts",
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
	alias: {
		"next/headers": "next/headers.js",
		"next/server": "next/server.js",
		"cloudflare:workers": "./server/runtime/cloudflare-workers.ts",
	},
	logLevel: "silent",
});
const kite = await import(pathToFileURL(join(directory, "entry.mjs")).href);

// The authenticator secret the other second-factor tests use (an RFC 4648 example, not a real account's).
const SECRET = "JBSWY3DPEHPK3PXP";

async function setup(t) {
	const db = new kite.SqliteDatabase(":memory:");
	t.after(() => db.db.close());
	await kite.applyMigrations(db, join(root, "drizzle/migrations"));
	db.db
		.prepare(
			`INSERT INTO users (id, email, password_hash, name, created_at, totp_secret, totp_enabled)
			VALUES ('alice', 'alice@example.com', 'hash', 'Alice', 1, ?, 1)`,
		)
		.run(SECRET);
	const env = { DB: db };
	globalThis.__kiteNodeEnv = env;
	t.after(() => delete globalThis.__kiteNodeEnv);
	return env;
}

/** A six-digit code no step of the current window accepts. */
async function wrongCode() {
	for (let offset = 1000; ; offset += 1) {
		const code = await kite.hotp(SECRET, kite.totpCounter() + offset);
		if ((await kite.matchTotpStep(SECRET, code)) === null) return code;
	}
}

async function submit(env, code, index) {
	const challengeToken = await kite.createLoginChallenge(env, "alice");
	return kite.verify(
		new Request("http://localhost:3200/api/auth/mfa/verify", {
			method: "POST",
			headers: { "Content-Type": "application/json", "cf-connecting-ip": `203.0.113.${index + 1}` },
			body: JSON.stringify({ challengeToken, code }),
		}),
	);
}

test("wrong codes from many addresses and challenges reach the account limit", async (t) => {
	const env = await setup(t);
	const wrong = await wrongCode();
	for (let index = 0; index < kite.MAX_FAILED_SECOND_FACTOR_ATTEMPTS; index += 1) {
		assert.equal((await submit(env, wrong, index)).status, 401, `wrong code ${index + 1} is checked`);
	}
	const refused = await submit(env, wrong, kite.MAX_FAILED_SECOND_FACTOR_ATTEMPTS);
	assert.equal(refused.status, 429);
	assert.equal(refused.headers.get("retry-after"), String(kite.SECOND_FACTOR_WINDOW_SECONDS));
	assert.match((await refused.json()).error, /Too many wrong codes/);

	const right = await submit(env, await kite.totp(SECRET), kite.MAX_FAILED_SECOND_FACTOR_ATTEMPTS + 1);
	assert.equal(right.status, 429, "the right code waits for the window too");
	assert.equal(right.headers.get("set-cookie"), null);
});
