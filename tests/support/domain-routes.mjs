import { rmSync } from "node:fs";
import { join } from "node:path";
import { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./bundle-directory.mjs";
import { migrationsDir } from "./module-database.mjs";
import { root } from "./modules-bundle.mjs";

/** The domain routes as the app serves them, in one bundle. */
export async function loadDomainRoutes() {
	const directory = makeBundleDirectory("kite-domain-routes-");
	after(() => rmSync(directory, { recursive: true, force: true }));
	await build({
		stdin: {
			contents: `
				export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
				export { applyMigrations } from "./server/runtime/migrate.ts";
				export { createSession } from "./src/lib/auth/session.ts";
				export { GET as available } from "./src/app/api/domains/available/route.ts";
				export { POST as add } from "./src/app/api/domains/route.ts";
				export { listZones, ZONE_LIST_LIMIT } from "./src/lib/cloudflare-api.ts";
				export { POST as check } from "./src/app/api/domains/check/route.ts";
				export { POST as register } from "./src/app/api/auth/register/route.ts";
				export { PATCH as saveMailbox } from "./src/app/api/mailboxes/[id]/route.ts";
				export { POST as setupReceivingAgain } from "./src/app/api/domains/[id]/receiving/[provider]/route.ts";
				export { POST as setupMx } from "./src/app/api/setup/domain/mx/route.ts";
				export { ensureMailboxDomainRouting } from "./src/lib/mailboxes/domain-addresses.ts";
				export { getDb } from "./src/db/index.ts";
				export * from "./src/lib/domains/catch-all-utils.ts";
				export { addDomainAsRequested } from "./src/lib/domains/service.ts";
				export { getDomainProvisioningError } from "./src/lib/domains/errors.ts";
				export { mayReplaceMx } from "./src/lib/domains/mx-conflict.ts";
				export * from "./src/app/(admin)/domains/cloudflare-zones-utils.ts";
			`,
			resolveDir: root,
			sourcefile: "domain-routes-entry.ts",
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
	return import(pathToFileURL(join(directory, "entry.mjs")).href);
}

/**
 * An install with its primary admin (`owner`), a second admin who may manage domains (`other`), a helper the owner made
 * who works on the owner's domains (`helper`), an admin who may not (`plain`) and a member. `call(route, who, body)`
 * asks a route as one of them.
 */
export async function domainInstall(t, kite, { env: extra = {}, domains = [] } = {}) {
	const database = new kite.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await kite.applyMigrations(database, migrationsDir);
	const user = database.db.prepare(
		`INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, can_manage_domains, can_manage_mailboxes, created_by_user_id, created_at)
		VALUES (?, ?, 'hash', ?, ?, ?, ?, ?, ?, 1)`,
	);
	user.run("owner", "owner@example.com", "Owner", "admin", 1, 1, 1, null);
	user.run("other", "other@example.com", "Other", "admin", 0, 1, 0, null);
	user.run("helper", "helper@example.com", "Helper", "admin", 0, 1, 1, "owner");
	user.run("plain", "plain@example.com", "Plain", "admin", 0, 0, 0, null);
	user.run("member", "member@example.com", "Member", "user", 0, 0, 0, null);
	const domain = database.db.prepare(
		"INSERT INTO domains (id, user_id, hostname, zone_id, created_at) VALUES (?, ?, ?, ?, 1)",
	);
	for (const [index, row] of domains.entries())
		domain.run(`dom-${index}`, row.userId ?? "owner", row.hostname, row.zoneId ?? "manual");
	const env = { DB: database, CF_TOKEN: "secret-token-value", ...extra };
	globalThis.__kiteNodeEnv = env;
	t.after(() => delete globalThis.__kiteNodeEnv);

	async function call(route, who, body, params) {
		const headers = {
			Origin: "https://kite.test",
			"Content-Type": "application/json",
			Authorization: `Bearer ${who ? await kite.createSession(env, who) : "no-such-session"}`,
		};
		const response = await route(
			new Request("https://kite.test/api/domains", {
				method: body ? "POST" : "GET",
				headers,
				body: body ? JSON.stringify(body) : undefined,
			}),
			params && { params: Promise.resolve(params) },
		);
		const text = await response.text();
		return { status: response.status, headers: response.headers, text, body: JSON.parse(text) };
	}
	const hostnames = () =>
		database.db
			.prepare("SELECT hostname FROM domains ORDER BY hostname")
			.all()
			.map((row) => row.hostname);
	return { env, call, hostnames };
}
