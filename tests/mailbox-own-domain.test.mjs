import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = makeBundleDirectory("kite-mailbox-domain-test-");
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { createSession } from "./src/lib/auth/session.ts";
			export { generateApiKey } from "./src/lib/api-keys.ts";
			export { POST as dashboardCreate } from "./src/app/api/mailboxes/route.ts";
			export { PATCH as dashboardUpdate } from "./src/app/api/mailboxes/[id]/route.ts";
			export { POST as apiCreate } from "./src/app/api/v1/mailboxes/route.ts";
			export { setupCloudflareReceiving } from "./src/lib/domains/receiving.ts";
			export { getDb } from "./src/db/index.ts";
			export { PATCH as apiUpdate } from "./src/app/api/v1/mailboxes/[id]/route.ts";
		`,
		resolveDir: root,
		sourcefile: "mailbox-own-domain-test-entry.ts",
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
const {
	SqliteDatabase,
	applyMigrations,
	createSession,
	generateApiKey,
	dashboardCreate,
	dashboardUpdate,
	apiCreate,
	apiUpdate,
	setupCloudflareReceiving,
	getDb,
} = await import(pathToFileURL(join(directory, "entry.mjs")).href);
const key = generateApiKey();

/** Three domains of one admin; Cloudflare refuses the token on those in `refused`, as for a zone of another account. */
async function fixture(t, { refused = [], rules = [], failDelete = false } = {}) {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, can_manage_users, created_at) VALUES
			('admin', 'owner@one.test', 'hash', 'Owner', 'admin', 1, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES
			('one', 'admin', 'one.test', 'zone-one', 'active', 1),
			('two', 'admin', 'two.test', 'zone-two', 'active', 1),
			('three', 'admin', 'three.test', 'zone-three', 'active', 1);
	`);
	database.db
		.prepare(
			"INSERT INTO api_keys (id, user_id, name, prefix, key_hash, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		)
		.run("key", "admin", "Test", key.prefix, key.hash, '["mailboxes"]', 1);
	const env = { DB: database, CF_TOKEN: "test-only", KITE_RUNTIME: "node" };
	globalThis.__kiteNodeEnv = env;
	t.after(() => {
		delete globalThis.__kiteNodeEnv;
	});
	const session = await createSession(env, "admin");
	const current = structuredClone(rules);
	const zones = new Set();
	t.mock.method(globalThis, "fetch", async (url, init = {}) => {
		const parsed = new URL(url);
		assert.equal(parsed.origin, "https://api.cloudflare.com", "tests must never contact a real service");
		// Everything receiving setup asks besides the rules: routing is on and no other MX exists.
		if (!parsed.pathname.includes("/email/routing/rules"))
			return Response.json({ success: true, result: parsed.pathname.endsWith("/dns_records") ? [] : {} });
		const match = parsed.pathname.match(/^\/client\/v4\/zones\/([^/]+)\/email\/routing\/rules(?:\/([^/]+))?$/);
		assert.ok(match, parsed.pathname);
		const [, zoneId, ruleId] = match;
		zones.add(zoneId);
		if (refused.includes(zoneId))
			return Response.json(
				{ success: false, errors: [{ code: 10000, message: "Authentication error" }] },
				{ status: 403 },
			);
		const method = init.method ?? "GET";
		if (method === "GET") return Response.json({ success: true, result: current.filter((r) => r.zoneId === zoneId) });
		if (method === "POST") {
			const rule = { ...JSON.parse(init.body), id: `new-${current.length}-${zoneId}`, zoneId };
			current.push(rule);
			return Response.json({ success: true, result: rule });
		}
		assert.equal(method, "DELETE");
		if (failDelete) return Response.json({ success: false, errors: [{ message: "Busy" }] }, { status: 500 });
		current.splice(
			current.findIndex((rule) => rule.id === ruleId),
			1,
		);
		return Response.json({ success: true, result: null });
	});
	const request = (kind, method, path, body) =>
		new Request(`https://kite.test/api/${kind === "dashboard" ? "" : "v1/"}mailboxes${path}`, {
			method,
			headers: {
				Authorization: `Bearer ${kind === "dashboard" ? session : key.fullKey}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify(body),
		});
	return {
		env,
		zones,
		clearRules: () => current.splice(0),
		addresses: () => current.map((rule) => rule.matchers[0].value).sort(),
		mailbox: () => database.db.prepare("SELECT * FROM mailboxes WHERE local_part = 'hello'").get(),
		create: (kind, extra = {}) =>
			(kind === "dashboard" ? dashboardCreate : apiCreate)(
				request(kind, "POST", "", { domainId: "one", localPart: "hello", displayName: "Hello", ...extra }),
			),
		update: (kind, id, body) =>
			(kind === "dashboard" ? dashboardUpdate : apiUpdate)(request(kind, "PATCH", `/${id}`, body), {
				params: Promise.resolve({ id }),
			}),
	};
}

test("a new mailbox uses its own domain only, so another domain Cloudflare refuses cannot block it", async (t) => {
	const f = await fixture(t, { refused: ["zone-three"] });
	const response = await f.create("dashboard");
	assert.equal(response.status, 200, await response.clone().text());
	assert.equal(f.mailbox().use_all_domains, 0);
	assert.deepEqual(f.addresses(), ["hello@one.test"]);
	assert.deepEqual([...f.zones], ["zone-one"]);
});

test("use all domains is a choice in the dashboard and still the default of the admin API", async (t) => {
	for (const [kind, extra, status] of [
		["dashboard", { useAllDomains: true }, 200],
		["api", {}, 201],
	]) {
		const f = await fixture(t, {});
		assert.equal((await f.create(kind, extra)).status, status);
		assert.equal(f.mailbox().use_all_domains, 1);
		assert.deepEqual(f.addresses(), ["hello@one.test", "hello@three.test", "hello@two.test"]);
		t.mock.restoreAll();
	}
	const f = await fixture(t, { refused: ["zone-three"] });
	assert.equal((await f.create("api", { useAllDomains: false })).status, 201);
	assert.deepEqual(f.addresses(), ["hello@one.test"]);
});

const existingRule = {
	id: "existing",
	zoneId: "zone-two",
	enabled: true,
	name: "Route hello@two.test to kite",
	actions: [{ type: "worker", value: ["kite"] }],
	matchers: [{ type: "literal", field: "to", value: "hello@two.test" }],
};

for (const kind of ["dashboard", "api"]) {
	test(`${kind}: a refused domain removes the new rules, keeps existing ones and is named`, async (t) => {
		const f = await fixture(t, { refused: ["zone-three"], rules: [existingRule] });
		const response = await f.create(kind, { useAllDomains: true });
		assert.equal(response.status, 502);
		assert.match((await response.json()).error, /^Could not set up mail for hello@three\.test: .*403/);
		assert.equal(f.mailbox(), undefined);
		assert.deepEqual(f.addresses(), ["hello@two.test"]);
	});

	test(`${kind}: turning on all domains for an existing mailbox leaves nothing behind when it fails`, async (t) => {
		const f = await fixture(t, { refused: ["zone-three"] });
		await f.create(kind, { useAllDomains: false });
		const { id } = f.mailbox();
		const response = await f.update(kind, id, { useAllDomains: true });
		assert.equal(response.status, 502);
		assert.match((await response.json()).error, /^Could not set up mail for hello@three\.test: /);
		assert.equal(f.mailbox().use_all_domains, 0);
		assert.deepEqual(f.addresses(), ["hello@one.test"]);
	});
}

test("says so when new rules could not be removed again", async (t) => {
	t.mock.method(console, "error", () => {});
	const f = await fixture(t, { refused: ["zone-three"], failDelete: true });
	const response = await f.create("dashboard", { useAllDomains: true });
	assert.equal(response.status, 502);
	assert.match((await response.json()).error, /hello@three\.test.*could not be removed/s);
	assert.equal(f.mailbox(), undefined);
});

test("setting up Cloudflare receiving again keeps a mailbox on its own domain", async (t) => {
	for (const [useAllDomains, expected] of [
		[false, ["hello@one.test"]],
		[true, ["hello@one.test", "hello@three.test", "hello@two.test"]],
	]) {
		const f = await fixture(t);
		await f.create("dashboard", { useAllDomains });
		f.clearRules();
		const domain = await getDb(f.env).query.domains.findFirst({ where: (row, { eq }) => eq(row.id, "one") });
		await setupCloudflareReceiving(f.env, domain, { replaceMx: false });
		assert.deepEqual(f.addresses(), expected);
		t.mock.restoreAll();
	}
});
