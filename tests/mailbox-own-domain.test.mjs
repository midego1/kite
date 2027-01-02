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
			export { registerAdminMcpTools } from "./src/lib/mcp/admin-tools.ts";
			export { createMailbox as onboardingMailbox } from "./src/app/(auth)/onboarding/utils.ts";
			export { addManagedMailbox } from "./src/app/(admin)/accounts/[id]/utils.ts";
			export { createAccountMailbox } from "./src/components/settings/connected-accounts/new-mailbox-utils.ts";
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
	registerAdminMcpTools,
	onboardingMailbox,
	addManagedMailbox,
	createAccountMailbox,
} = await import(pathToFileURL(join(directory, "entry.mjs")).href);
const key = generateApiKey();

/**
 * Three domains of one admin; Cloudflare refuses the token on those in `refused`, as for a zone of another account.
 * `answer` may take over a request (return a Response) or hold it up; `apply` carries it out first.
 */
async function fixture(t, { refused = [], rules = [], failDelete = false, answer } = {}) {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, can_manage_users, created_at) VALUES
			('admin', 'owner@one.test', 'hash', 'Owner', 'admin', 1, 1),
			('member', 'member@one.test', 'hash', 'Member', 'user', 0, 1);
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
	const sessions = { admin: await createSession(env, "admin"), member: await createSession(env, "member") };
	const current = structuredClone(rules);
	const zones = new Set();
	let made = 0;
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
		const apply = () => carryOut(method, zoneId, ruleId, init.body);
		return (await answer?.({ method, zoneId, apply })) ?? apply();
	});
	function carryOut(method, zoneId, ruleId, body) {
		if (method === "GET") return Response.json({ success: true, result: current.filter((r) => r.zoneId === zoneId) });
		if (method === "POST") {
			const rule = { ...JSON.parse(body), id: `new-${(made += 1)}-${zoneId}`, zoneId };
			current.push(rule);
			return Response.json({ success: true, result: rule });
		}
		if (method === "PUT") {
			const rule = current.find((item) => item.id === ruleId);
			Object.assign(rule, JSON.parse(body));
			return Response.json({ success: true, result: rule });
		}
		assert.equal(method, "DELETE");
		if (failDelete) return Response.json({ success: false, errors: [{ message: "Busy" }] }, { status: 500 });
		current.splice(
			current.findIndex((rule) => rule.id === ruleId),
			1,
		);
		return Response.json({ success: true, result: null });
	}
	const request = (kind, method, path, body, user = "admin") =>
		new Request(`https://kite.test/api/${kind === "dashboard" ? "" : "v1/"}mailboxes${path}`, {
			method,
			headers: {
				Authorization: `Bearer ${kind === "dashboard" ? sessions[user] : key.fullKey}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify(body),
		});
	return {
		env,
		zones,
		rules: current,
		exec: (sql) => database.db.exec(sql),
		domain: (id) => getDb(env).query.domains.findFirst({ where: (row, { eq }) => eq(row.id, id) }),
		clearRules: () => current.splice(0),
		addresses: () => current.map((rule) => rule.matchers[0].value).sort(),
		mailbox: () => database.db.prepare("SELECT * FROM mailboxes WHERE local_part = 'hello'").get(),
		create: (kind, extra = {}) =>
			(kind === "dashboard" ? dashboardCreate : apiCreate)(
				request(kind, "POST", "", { domainId: "one", localPart: "hello", displayName: "Hello", ...extra }),
			),
		update: (kind, id, body, user) =>
			(kind === "dashboard" ? dashboardUpdate : apiUpdate)(request(kind, "PATCH", `/${id}`, body, user), {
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

const MAY_BE_LEFT = /may not have been undone\. Check the mailbox and Email Routing in Cloudflare\.$/;

test("says so when new rules could not be removed again", async (t) => {
	t.mock.method(console, "error", () => {});
	const f = await fixture(t, { refused: ["zone-three"], failDelete: true });
	const response = await f.create("dashboard", { useAllDomains: true });
	assert.equal(response.status, 502);
	const { error } = await response.json();
	assert.match(error, /hello@three\.test/);
	assert.match(error, MAY_BE_LEFT);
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
		await setupCloudflareReceiving(f.env, await f.domain("one"), { replaceMx: false });
		assert.deepEqual(f.addresses(), expected);
		t.mock.restoreAll();
	}
});

test("setting up Cloudflare receiving again puts back the alias of a mailbox on another domain", async (t) => {
	// Slow enough that two requests for one address would both find no rule yet.
	const answer = async ({ method }) => {
		if (method === "POST") await new Promise((resolve) => setTimeout(resolve, 50));
	};
	const f = await fixture(t, { answer });
	await f.create("dashboard");
	f.exec(`INSERT INTO mailbox_aliases (id, mailbox_id, domain_id, local_part, created_at)
		SELECT 'alias', id, 'two', 'info', 1 FROM mailboxes WHERE local_part = 'hello'`);
	f.clearRules();
	await setupCloudflareReceiving(f.env, await f.domain("two"), { replaceMx: false });
	assert.deepEqual(f.addresses(), ["info@two.test"]);

	// A mailbox on the domain itself brings its alias along: one rule each, not two.
	f.exec("UPDATE mailbox_aliases SET domain_id = 'one'");
	f.clearRules();
	await setupCloudflareReceiving(f.env, await f.domain("one"), { replaceMx: false });
	assert.deepEqual(f.addresses(), ["hello@one.test", "info@one.test"]);
});

test("only an admin is told which domain was refused and what Cloudflare said", async (t) => {
	const logged = t.mock.method(console, "error", () => {});
	const f = await fixture(t, { refused: ["zone-three"] });
	await f.create("dashboard");
	const { id } = f.mailbox();
	const asAdmin = await f.update("dashboard", id, { useAllDomains: true });
	assert.match((await asAdmin.json()).error, /hello@three\.test.*zone-three/);

	f.exec("UPDATE mailboxes SET user_id = 'member' WHERE local_part = 'hello'");
	logged.mock.resetCalls();
	const asMember = await f.update("dashboard", id, { useAllDomains: true }, "member");
	assert.equal(asMember.status, 502);
	assert.deepEqual(await asMember.json(), {
		error: "Failed to configure inbound routing for all domains. Please try saving again.",
	});
	assert.match(String(logged.mock.calls[0].arguments[1]), /hello@three\.test.*zone-three/);
});

for (const kind of ["dashboard", "api"]) {
	test(`${kind}: saving a mailbox already on all domains keeps a rule it could put back`, async (t) => {
		t.mock.method(console, "error", () => {});
		const refused = [];
		const f = await fixture(t, { refused });
		await f.create(kind, { useAllDomains: true });
		f.clearRules();
		refused.push("zone-three");
		const response = await f.update(kind, f.mailbox().id, { displayName: "Hi", useAllDomains: true });
		assert.equal(response.status, 502);
		assert.match((await response.json()).error, /^Could not set up mail for hello@three\.test: /);
		assert.deepEqual(f.addresses(), ["hello@one.test", "hello@two.test"]);
		assert.equal(f.mailbox().use_all_domains, 1);
	});

	test(`${kind}: a save the database refuses takes the new rules back and keeps the SQL to itself`, async (t) => {
		t.mock.method(console, "error", () => {});
		const f = await fixture(t);
		await f.create(kind, { useAllDomains: false });
		f.exec("CREATE TRIGGER refuse BEFORE UPDATE ON mailboxes BEGIN SELECT RAISE(ABORT, 'database down'); END");
		const response = await f.update(kind, f.mailbox().id, { useAllDomains: true });
		assert.equal(response.status, 502);
		assert.deepEqual(await response.json(), { error: "The mailbox may not have been saved. Check it and try again." });
		assert.equal(f.mailbox().use_all_domains, 0);
		assert.deepEqual(f.addresses(), ["hello@one.test"]);
	});
}

const refusal = () =>
	Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 403 });

/** Holds the first request for `zone` until `meanwhile` has run, then refuses it. */
function refuseFirst(zone, meanwhile) {
	let first = true;
	return async ({ zoneId }) => {
		if (zoneId !== zone || !first) return;
		first = false;
		// The other domains of this attempt have their rules by then.
		await new Promise((resolve) => setTimeout(resolve, 50));
		await meanwhile();
		return refusal();
	};
}

test("two saves at once: the one that fails leaves the rules of the one that succeeded", async (t) => {
	t.mock.method(console, "error", () => {});
	let second;
	const f = await fixture(t, {
		answer: refuseFirst("zone-three", async () => {
			second = await f.update("dashboard", f.mailbox().id, { useAllDomains: true });
		}),
	});
	await f.create("dashboard");
	const first = await f.update("dashboard", f.mailbox().id, { useAllDomains: true });
	assert.deepEqual([first.status, second.status], [502, 200]);
	assert.equal(f.mailbox().use_all_domains, 1);
	assert.deepEqual(f.addresses(), ["hello@one.test", "hello@three.test", "hello@two.test"]);
});

test("a failed new mailbox leaves the rule of a mailbox made on that address meanwhile", async (t) => {
	let second;
	const f = await fixture(t, {
		answer: refuseFirst("zone-three", async () => {
			second = await f.create("api", { domainId: "two", useAllDomains: false });
		}),
	});
	const first = await f.create("api");
	assert.deepEqual([first.status, second.status], [502, 201]);
	assert.equal(f.mailbox().domain_id, "two");
	assert.deepEqual(f.addresses(), ["hello@two.test"]);
});

const other = (columns, values) =>
	`INSERT INTO mailboxes (id, user_id, domain_id, local_part, use_all_domains, created_at${columns}) VALUES ${values};`;
for (const [who, sql] of [
	["a disabled mailbox", other(", disabled", "('x', 'admin', 'two', 'hello', 0, 1, 1)")],
	[
		"an alias of a mailbox on another domain",
		`${other("", "('x', 'admin', 'three', 'other', 0, 1)")}
		INSERT INTO mailbox_aliases (id, mailbox_id, domain_id, local_part, created_at) VALUES ('a', 'x', 'two', 'hello', 1);`,
	],
	[
		"the assistant",
		"INSERT INTO assistant_addresses (id, domain_id, local_part, created_at) VALUES ('a', 'two', 'hello', 1);",
	],
	["nobody", ""],
]) {
	test(`after a failed attempt an address keeps its rule only while it is in use: ${who}`, async (t) => {
		for (const rules of [[], [{ ...existingRule, enabled: false }]]) {
			const f = await fixture(t, { rules, answer: refuseFirst("zone-three", () => f.exec(sql)) });
			assert.equal((await f.create("dashboard", { useAllDomains: true })).status, 502);
			const expected = who === "nobody" ? rules.map(() => false) : [true];
			assert.deepEqual(
				f.rules.map((rule) => [rule.matchers[0].value, rule.enabled]),
				expected.map((enabled) => ["hello@two.test", enabled]),
			);
			t.mock.restoreAll();
		}
	});
}

for (const [what, lost] of [
	["an unreadable answer", () => new Response("<html>502</html>", { status: 502 })],
	["a server error", () => Response.json({ success: false, errors: [{ message: "Busy" }] }, { status: 500 })],
	["a lost connection", () => Promise.reject(new TypeError("fetch failed"))],
]) {
	test(`a rule Cloudflare made with ${what} is found and removed`, async (t) => {
		const f = await fixture(t, {
			answer: async ({ method, zoneId, apply }) => {
				if (method !== "POST" || zoneId !== "zone-three") return;
				apply();
				return lost();
			},
		});
		const response = await f.create("dashboard", { useAllDomains: true });
		assert.equal(response.status, 502);
		const { error } = await response.json();
		assert.match(error, /^Could not set up mail for hello@three\.test: /);
		assert.doesNotMatch(error, MAY_BE_LEFT);
		assert.equal(f.mailbox(), undefined);
		assert.deepEqual(f.addresses(), []);
	});
}

test("says so when nobody can tell whether Cloudflare made a rule, and still removes the others", async (t) => {
	t.mock.method(console, "error", () => {});
	let away = false;
	const f = await fixture(t, {
		answer: async ({ method, zoneId, apply }) => {
			if (zoneId !== "zone-three" || (method === "GET" && !away)) return;
			if (method === "POST") apply();
			away = true;
			throw new TypeError("fetch failed");
		},
	});
	const response = await f.create("dashboard", { useAllDomains: true });
	assert.equal(response.status, 502);
	assert.match((await response.json()).error, MAY_BE_LEFT);
	assert.deepEqual(f.addresses(), ["hello@three.test"]);
});

test("keeps the rules and says so when the database cannot be read before removing them", async (t) => {
	t.mock.method(console, "error", () => {});
	const f = await fixture(t, {
		answer: refuseFirst("zone-three", () => {
			const prepare = f.env.DB.prepare.bind(f.env.DB);
			t.mock.method(f.env.DB, "prepare", (query) => {
				if (/^\s*select/i.test(query)) throw new Error("database down");
				return prepare(query);
			});
		}),
	});
	const response = await f.create("dashboard", { useAllDomains: true });
	assert.equal(response.status, 502);
	const { error } = await response.json();
	assert.match(error, /^Could not set up mail for hello@three\.test: /);
	assert.match(error, MAY_BE_LEFT);
	assert.equal(f.mailbox(), undefined);
	assert.deepEqual(f.addresses(), ["hello@one.test", "hello@two.test"]);
});

test("a failed new mailbox that cannot be deleted is reported and keeps its rules", async (t) => {
	t.mock.method(console, "error", () => {});
	const f = await fixture(t, { refused: ["zone-three"] });
	f.exec("CREATE TRIGGER refuse BEFORE DELETE ON mailboxes BEGIN SELECT RAISE(ABORT, 'database down'); END");
	const response = await f.create("dashboard", { useAllDomains: true });
	assert.equal(response.status, 502);
	assert.match((await response.json()).error, MAY_BE_LEFT);
	assert.ok(f.mailbox());
	assert.deepEqual(f.addresses(), ["hello@one.test", "hello@two.test"]);
});

test("the first mailbox gets all domains, one from an account page or a connected account its own", async (t) => {
	for (const [send, all] of [
		[() => onboardingMailbox("one", "hello"), 1],
		[() => addManagedMailbox({ id: "admin", name: "Owner" }, { domainId: "one", localPart: "hello" }), 0],
		[() => createAccountMailbox({ domainId: "one", localPart: "hello" }), 0],
	]) {
		let body;
		t.mock.method(globalThis, "fetch", async (url, init) => {
			assert.equal(url, "/api/mailboxes");
			body = JSON.parse(init.body);
			return Response.json({ error: "Only the request matters here" }, { status: 400 });
		});
		await send().catch(() => {});
		t.mock.restoreAll();
		const f = await fixture(t);
		assert.equal((await f.create("dashboard", body)).status, 200);
		assert.equal(f.mailbox().use_all_domains, all);
		t.mock.restoreAll();
	}
});

test("the MCP tool says that a new mailbox gets all domains unless told otherwise", () => {
	const tools = new Map();
	registerAdminMcpTools(
		{ registerTool: (name, { description }) => tools.set(name, description) },
		{},
		{ scopes: ["mailboxes"] },
	);
	assert.match(tools.get("manage_mailboxes"), /useAllDomains\? \(defaults to true/);
});
