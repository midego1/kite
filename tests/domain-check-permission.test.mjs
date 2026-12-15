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
 * The domain check looks a name up on the install's Cloudflare account, so only someone who may manage domains can
 * ask (adapted from Mailflare 1b3369a6, GHSA-wq38-466q-qhw7).
 */
const directory = makeBundleDirectory("kite-domain-check-permission-");
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export { POST } from "./src/app/api/domains/check/route.ts";
		`,
		resolveDir: root,
		sourcefile: "domain-check-permission-entry.ts",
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

test("a user who cannot manage domains is refused before Cloudflare is asked", async (t) => {
	const database = new m.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await m.applyMigrations(database, migrationsDir);
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('member', 'member@example.com', 'hash', 'Member', 'user', 1);
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('owner', 'owner@example.com', 'hash', 'Owner', 'admin', 1, 1);
	`);
	const env = { DB: database, CF_TOKEN: "token" };
	globalThis.__kiteNodeEnv = env;
	t.after(() => delete globalThis.__kiteNodeEnv);
	const asked = [];
	const realFetch = globalThis.fetch;
	globalThis.fetch = async (input) => {
		asked.push(String(input));
		return Response.json({ success: true, result: [], errors: [] });
	};
	t.after(() => {
		globalThis.fetch = realFetch;
	});
	const check = async (who) =>
		m.POST(
			new Request("https://kite.test/api/domains/check", {
				method: "POST",
				headers: {
					Origin: "https://kite.test",
					Authorization: `Bearer ${await m.createSession(env, who)}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ hostname: "example.test" }),
			}),
		);
	assert.equal((await check("member")).status, 403);
	assert.deepEqual(asked, []);
	assert.notEqual((await check("owner")).status, 403);
	assert.ok(asked.length > 0, "a domain manager's check reaches Cloudflare");
});
