import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { migrationsDir } from "./support/module-database.mjs";
import { root } from "./support/modules-bundle.mjs";

/**
 * Sensitive changes need a fresh proof of who is at the keyboard, not just the session (adapted from Mailflare
 * 9ab817bc, GHSA-8xf8-rgr9-gjmv), and a password or two-step change ends every other session and every API key
 * (adapted from Mailflare 587f3629, GHSA-rg7w-93gf-m7vg).
 */
const directory = makeBundleDirectory("kite-step-up-");
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export { hashPassword } from "./src/lib/auth/password.ts";
			export { totp } from "./src/lib/auth/totp.ts";
			export * as utils from "./src/lib/auth/step-up-utils.ts";
			export { revokedAccessText, parseStepUpCookie, addressChangeNeedsProof } from "./src/lib/auth/step-up-utils.ts";
			export { POST as stepUp } from "./src/app/api/auth/step-up/route.ts";
			export { POST as createApiKey } from "./src/app/api/api-keys/route.ts";
			export { POST as createMcpKey } from "./src/app/api/agent/mcp-keys/route.ts";
			export { PATCH as changePassword } from "./src/app/api/settings/password/route.ts";
			export { PATCH as updateProfile } from "./src/app/api/settings/profile/route.ts";
			export { PATCH as updateForwarding } from "./src/app/api/settings/forwarding/route.ts";
			export { POST as disableMfa } from "./src/app/api/settings/mfa/disable/route.ts";
			export { POST as passkeyOptions } from "./src/app/api/settings/passkeys/options/route.ts";
		`,
		resolveDir: root,
		sourcefile: "step-up-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	sourcemap: "inline",
	absWorkingDir: root,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: {
		"next/headers": "next/headers.js",
		"next/server": "next/server.js",
		"cloudflare:workers": "./server/runtime/cloudflare-workers.ts",
	},
	logLevel: "silent",
});
const m = await import(pathToFileURL(join(directory, "entry.mjs")).href);

const PASSWORD = "correct horse battery";
const TOTP_SECRET = "JBSWY3DPEHPK3PXP";

async function setup(t, { totpEnabled = false } = {}) {
	const database = new m.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await m.applyMigrations(database, migrationsDir);
	database.db
		.prepare(
			`INSERT INTO users (id, email, password_hash, name, role, totp_secret, totp_enabled, created_at)
			 VALUES ('alice', 'alice@example.com', ?, 'Alice', 'user', ?, ?, 1)`,
		)
		.run(m.hashPassword(PASSWORD), totpEnabled ? TOTP_SECRET : null, totpEnabled ? 1 : 0);
	const env = { DB: database };
	globalThis.__kiteNodeEnv = env;
	t.after(() => delete globalThis.__kiteNodeEnv);
	const session = await m.createSession(env, "alice");
	return { database, env, session };
}

/**
 * A browser for one session: it keeps the step-up cookie a proof sets, as the real one does. The session itself goes
 * as a bearer token, which the routes read without a Next request scope.
 */
function browser(session) {
	const jar = new Map();
	return {
		jar,
		async send(handler, path, { method = "POST", body, params } = {}) {
			const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
			const request = new Request(`https://kite.test${path}`, {
				method,
				headers: {
					Origin: "https://kite.test",
					Authorization: `Bearer ${session}`,
					Cookie: cookie,
					"Content-Type": "application/json",
				},
				body: body === undefined ? undefined : JSON.stringify(body),
			});
			const response = await (params ? handler(request, { params: Promise.resolve(params) }) : handler(request));
			for (const line of response.headers.getSetCookie?.() ?? []) {
				const [pair] = line.split(";");
				const index = pair.indexOf("=");
				jar.set(pair.slice(0, index), pair.slice(index + 1));
			}
			return response;
		},
	};
}

const newKey = { name: "Mail app", scopes: ["jmap"], mailboxIds: [] };

async function seedMailbox(database) {
	database.db.exec(`
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'alice', 'example.com', 'manual', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb1', 'alice', 'd1', 'alice', 1);
	`);
	return { ...newKey, mailboxIds: ["mb1"] };
}

test("a new API key needs a fresh proof, and the password gives one for this session only", async (t) => {
	const { database, env, session } = await setup(t);
	const key = await seedMailbox(database);
	const alice = browser(session);

	const refused = await alice.send(m.createApiKey, "/api/api-keys", { body: key });
	assert.equal(refused.status, 403);
	const body = await refused.json();
	assert.equal(body.code, "STEP_UP_REQUIRED");
	assert.deepEqual(body.stepUp, { methods: ["password"], secondFactor: false });
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM api_keys").get().n, 0);

	const wrong = await alice.send(m.stepUp, "/api/auth/step-up", { body: { password: "not it" } });
	assert.equal(wrong.status, 400);
	assert.equal(alice.jar.has("kite_step_up"), false);

	const proved = await alice.send(m.stepUp, "/api/auth/step-up", { body: { password: PASSWORD } });
	assert.equal(proved.status, 200);
	assert.ok(m.parseStepUpCookie(alice.jar.get("kite_step_up")), "the proof is a cookie");

	assert.equal((await alice.send(m.createApiKey, "/api/api-keys", { body: key })).status, 200);
	assert.equal(
		(await alice.send(m.createMcpKey, "/api/agent/mcp-keys", { body: { ...key, scopes: ["mcp:read"] } })).status,
		200,
	);

	// The same cookie in another session of the same account proves nothing.
	const other = browser(await m.createSession(env, "alice"));
	other.jar.set("kite_step_up", alice.jar.get("kite_step_up"));
	assert.equal((await other.send(m.createApiKey, "/api/api-keys", { body: key })).status, 403);
});

test("a proof lasts ten minutes", async (t) => {
	const { database, session } = await setup(t);
	const key = await seedMailbox(database);
	const alice = browser(session);
	await alice.send(m.stepUp, "/api/auth/step-up", { body: { password: PASSWORD } });
	database.db
		.prepare("UPDATE audit_logs SET created_at = ? WHERE action = 'auth.step_up'")
		.run(Math.floor(Date.now() / 1000) - 11 * 60);
	assert.equal((await alice.send(m.createApiKey, "/api/api-keys", { body: key })).status, 403);
});

test("a stolen step-up cookie without its secret proves nothing", async (t) => {
	const { database, session } = await setup(t);
	const key = await seedMailbox(database);
	const alice = browser(session);
	await alice.send(m.stepUp, "/api/auth/step-up", { body: { password: PASSWORD } });
	const { id } = m.parseStepUpCookie(alice.jar.get("kite_step_up"));
	alice.jar.set("kite_step_up", `${id}.${"A".repeat(43)}`);
	assert.equal((await alice.send(m.createApiKey, "/api/api-keys", { body: key })).status, 403);
});

test("a new recovery or forwarding address needs a proof; clearing one does not", async (t) => {
	const { database, session } = await setup(t);
	const alice = browser(session);
	const profile = (resetEmail) =>
		alice.send(m.updateProfile, "/api/settings/profile", { method: "PATCH", body: { name: "Alice", resetEmail } });
	assert.equal((await profile("")).status, 200);
	assert.equal((await profile("attacker@example.net")).status, 403);
	assert.equal(database.db.prepare("SELECT reset_email AS v FROM users").get().v, null);
	const forwarding = (forwardingEmail) =>
		alice.send(m.updateForwarding, "/api/settings/forwarding", { method: "PATCH", body: { forwardingEmail } });
	assert.equal((await forwarding("attacker@example.net")).status, 403);
	assert.equal((await forwarding("")).status, 200);

	await alice.send(m.stepUp, "/api/auth/step-up", { body: { password: PASSWORD } });
	assert.equal((await profile("alice@example.net")).status, 200);
	assert.equal(database.db.prepare("SELECT reset_email AS v FROM users").get().v, "alice@example.net");
	assert.equal(m.addressChangeNeedsProof("alice@example.net", " Alice@Example.net "), false);
});

test("adding a passkey takes the step-up proof instead of a password in the body", async (t) => {
	const { session } = await setup(t);
	const alice = browser(session);
	const before = await alice.send(m.passkeyOptions, "/api/settings/passkeys/options");
	assert.equal(before.status, 403);
	assert.equal((await before.json()).code, "STEP_UP_REQUIRED");
	await alice.send(m.stepUp, "/api/auth/step-up", { body: { password: PASSWORD } });
	assert.equal((await alice.send(m.passkeyOptions, "/api/settings/passkeys/options")).status, 200);
});

test("with two-step sign-in on, a password change also needs the second factor", async (t) => {
	const { session } = await setup(t, { totpEnabled: true });
	const alice = browser(session);
	const change = () =>
		alice.send(m.changePassword, "/api/settings/password", {
			method: "PATCH",
			body: { currentPassword: PASSWORD, newPassword: "a brand new password" },
		});
	const first = await change();
	assert.equal(first.status, 403);
	assert.deepEqual((await first.json()).stepUp, { methods: ["totp"], secondFactor: true });

	await alice.send(m.stepUp, "/api/auth/step-up", { body: { password: PASSWORD } });
	assert.equal((await change()).status, 403, "the password proves nothing the form did not already ask");

	const proved = await alice.send(m.stepUp, "/api/auth/step-up", { body: { code: await m.totp(TOTP_SECRET) } });
	assert.equal(proved.status, 200);
	assert.equal((await change()).status, 200);
});

test("a password change ends every other session and every API key, and says so", async (t) => {
	const { database, env, session } = await setup(t);
	await m.createSession(env, "alice");
	await m.createSession(env, "alice");
	database.db.exec(`
		INSERT INTO api_keys (id, kind, user_id, name, prefix, key_hash, scopes, created_at) VALUES
			('k1', 'legacy', 'alice', 'Script', 'p1', 'h1', '["read"]', 1),
			('k2', 'mcp', 'alice', 'Agent', 'p2', 'h2', '["mcp:read"]', 1),
			('k3', 'oauth', 'alice', 'App', 'p3', 'h3', '["mcp:read"]', 1),
			('k4', 'calendar_feed', 'alice', 'Calendar', 'p4', 'h4', '[]', 1);
	`);
	const alice = browser(session);
	const response = await alice.send(m.changePassword, "/api/settings/password", {
		method: "PATCH",
		body: { currentPassword: PASSWORD, newPassword: "a brand new password" },
	});
	assert.equal(response.status, 200);
	const { revoked } = await response.json();
	assert.deepEqual(revoked, { sessions: 2, apiKeys: 2, apps: 1, calendarLinks: 1 });
	assert.equal(
		m.revokedAccessText(revoked),
		"Signed out 2 other sessions and removed 2 API keys, 1 connected app and 1 calendar link.",
	);
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM api_keys").get().n, 0);
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM sessions").get().n, 1, "this session stays");
});

test("turning two-step sign-in off ends every other session and every API key too", async (t) => {
	const { database, env, session } = await setup(t, { totpEnabled: true });
	await m.createSession(env, "alice");
	database.db.exec(`
		INSERT INTO api_keys (id, kind, user_id, name, prefix, key_hash, scopes, created_at) VALUES
			('k1', 'legacy', 'alice', 'Script', 'p1', 'h1', '["read"]', 1);
	`);
	const alice = browser(session);
	const response = await alice.send(m.disableMfa, "/api/settings/mfa/disable", {
		body: { password: PASSWORD, code: await m.totp(TOTP_SECRET) },
	});
	assert.equal(response.status, 200);
	assert.deepEqual((await response.json()).revoked, { sessions: 1, apiKeys: 1, apps: 0, calendarLinks: 0 });
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM api_keys").get().n, 0);
	assert.equal(
		m.revokedAccessText({ sessions: 0, apiKeys: 0, apps: 0, calendarLinks: 0 }),
		"No other sessions or keys were active.",
	);
});

test("the pure rules: who may prove how, what a cookie and a 403 look like, and the one-line summary", () => {
	const u = m.utils;
	assert.deepEqual(u.stepUpChallenge({ totpEnabled: false, hasPasskeys: false }, false), {
		methods: ["password"],
		secondFactor: false,
	});
	assert.deepEqual(u.stepUpChallenge({ totpEnabled: true, hasPasskeys: true }, true).methods, ["totp", "passkey"]);
	assert.equal(u.proofSatisfies("password", false), true);
	assert.equal(u.proofSatisfies("password", true), false);
	assert.equal(u.proofSatisfies("totp", true), true);
	assert.equal(u.proofSatisfies("passkey", true), true);
	for (const method of ["password", "totp", "passkey"]) assert.equal(u.isStepUpMethod(method), true);
	assert.equal(u.isStepUpMethod("recovery"), false);

	assert.equal(u.parseStepUpCookie(undefined), null);
	assert.equal(u.parseStepUpCookie("aud_short.secret"), null);
	assert.deepEqual(u.parseStepUpCookie(`aud_${"a".repeat(21)}.${"b".repeat(43)}`), {
		id: `aud_${"a".repeat(21)}`,
		secret: "b".repeat(43),
	});

	const created = new Date(1_000_000_000);
	assert.equal(u.stepUpIsFresh(created, created.getTime() + u.STEP_UP_WINDOW_MS - 1), true);
	assert.equal(u.stepUpIsFresh(created, created.getTime() + u.STEP_UP_WINDOW_MS), false);
	assert.equal(u.stepUpIsFresh(created, created.getTime() - 120_000), false, "dated in the future");

	assert.equal(u.addressChangeNeedsProof(null, null), false);
	assert.equal(u.addressChangeNeedsProof(null, "new@example.net"), true);

	const body = {
		error: "x",
		code: u.STEP_UP_REQUIRED,
		stepUp: { methods: ["password", "passkey"], secondFactor: false },
	};
	assert.equal(u.isStepUpRequired(body), true);
	assert.equal(u.isStepUpRequired(null), false);
	assert.equal(u.isStepUpRequired("STEP_UP_REQUIRED"), false);
	assert.equal(u.isStepUpRequired({ ...body, code: "FORBIDDEN" }), false);
	assert.equal(u.isStepUpRequired({ ...body, stepUp: undefined }), false);
	assert.equal(u.isStepUpRequired({ ...body, stepUp: { methods: "password", secondFactor: false } }), false);
	assert.equal(u.isStepUpRequired({ ...body, stepUp: { methods: ["recovery"], secondFactor: false } }), false);
	assert.equal(u.isStepUpRequired({ ...body, stepUp: { methods: [], secondFactor: "no" } }), false);

	assert.deepEqual(
		u.countRevokedKeys([{ kind: "legacy" }, { kind: "mcp" }, { kind: "oauth" }, { kind: "calendar_feed" }]),
		{
			apiKeys: 2,
			apps: 1,
			calendarLinks: 1,
		},
	);
	assert.equal(
		u.revokedAccessText({ sessions: 1, apiKeys: 0, apps: 0, calendarLinks: 0 }),
		"Signed out 1 other session.",
	);
	assert.equal(u.revokedAccessText({ sessions: 0, apiKeys: 1, apps: 0, calendarLinks: 0 }), "Removed 1 API key.");
	assert.equal(
		u.revokedAccessText({ sessions: 0, apiKeys: 3, apps: 2, calendarLinks: 1 }),
		"Removed 3 API keys, 2 connected apps and 1 calendar link.",
	);
});
