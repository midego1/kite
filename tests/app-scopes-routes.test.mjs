import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

/**
 * Calendar and Drive with a native app's token (B8 of the macOS plan): the real routes, module guard, OAuth service and
 * session code, on a migrated SQLite database. An app reads and writes within its scopes, mails invitations only with
 * mail:send, reaches no Drive admin route and no linked folder, while a cookie session keeps its origin check. Only the
 * request's cookies (`next/headers`) and the calendar webhook fan-out are stubs.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundleDirectory = makeBundleDirectory("kite-app-scopes-routes-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));

const stubs = {
	name: "app-scopes-route-stubs",
	setup(builder) {
		builder.onResolve({ filter: /^next\/headers$/ }, (args) => ({ path: args.path, namespace: "stub-headers" }));
		builder.onLoad({ filter: /.*/, namespace: "stub-headers" }, () => ({
			contents: `
				export async function cookies() {
					return { get: (name) => (globalThis.__testCookies?.[name] ? { value: globalThis.__testCookies[name] } : undefined) };
				}
				export async function headers() { return new Headers(); }`,
			loader: "js",
		}));
		builder.onResolve({ filter: /^@\/lib\/calendar\/webhook-events$/ }, (args) => ({
			path: args.path,
			namespace: "stub-webhooks",
		}));
		builder.onLoad({ filter: /.*/, namespace: "stub-webhooks" }, () => ({
			contents: "export async function emitCalendarWrites() {}",
			loader: "js",
		}));
		builder.onResolve({ filter: /^@\/lib\/agent\/auto-read\/schedule$/ }, (args) => ({
			path: args.path,
			namespace: "stub-schedule",
		}));
		builder.onLoad({ filter: /.*/, namespace: "stub-schedule" }, () => ({
			contents: "export async function scheduleAgentWork() {}",
			loader: "js",
		}));
	},
};

// What the tests call besides the routes, bundled with them so the module state cache is the one the routes use.
const entry = join(bundleDirectory, "lib-entry.ts");
writeFileSync(
	entry,
	[
		`export { SqliteDatabase } from ${JSON.stringify(join(root, "server/runtime/sqlite-database.ts"))};`,
		`export { applyMigrations } from ${JSON.stringify(join(root, "server/runtime/migrate.ts"))};`,
		`export { registerClient, createAuthorizationCode, exchangeAuthorizationCode } from ${JSON.stringify(join(root, "src/lib/mcp/oauth/service.ts"))};`,
		`export { createSession } from ${JSON.stringify(join(root, "src/lib/auth/session.ts"))};`,
		`export { clearModuleStateCache } from ${JSON.stringify(join(root, "src/lib/modules/state.ts"))};`,
		`export { calendarKeyCanSendInvitations } from ${JSON.stringify(join(root, "src/lib/calendar/api-auth.ts"))};`,
	].join("\n"),
);

await build({
	entryPoints: {
		lib: entry,
		events: join(root, "src/app/api/calendar/events/route.ts"),
		event: join(root, "src/app/api/calendar/events/[eventId]/route.ts"),
		items: join(root, "src/app/api/drive/items/route.ts"),
		item: join(root, "src/app/api/drive/items/[id]/route.ts"),
		folders: join(root, "src/app/api/drive/folders/route.ts"),
		settings: join(root, "src/app/api/drive/settings/route.ts"),
		mounts: join(root, "src/app/api/drive/mounts/route.ts"),
		save: join(root, "src/app/api/drive/attachments/[id]/save/route.ts"),
	},
	outdir: bundleDirectory,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	splitting: true,
	sourcemap: "inline",
	absWorkingDir: root,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	plugins: [stubs],
	alias: {
		"next/server": "next/server.js",
		"next/navigation": "next/navigation.js",
		"cloudflare:workers": "./server/runtime/cloudflare-workers.ts",
	},
	logLevel: "silent",
});
const load = (name) => import(pathToFileURL(join(bundleDirectory, `${name}.mjs`)).href);
const lib = await load("lib");
const events = await load("events");
const event = await load("event");
const items = await load("items");
const item = await load("item");
const folders = await load("folders");
const settings = await load("settings");
const mounts = await load("mounts");
const save = await load("save");

for (const level of ["info", "warn", "error"]) console[level] = () => {};

const ORIGIN = "https://kite.test";
const APP = `${ORIGIN}/app`;
const REDIRECT = "net.midego.kite:/oauth";
// RFC 7636 Appendix B.
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

async function fixture(t) {
	const database = new lib.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await lib.applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at)
			VALUES ('user-1', 'owner@example.com', 'hash', 'Owner', 'admin', 1, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('domain-1', 'user-1', 'example.com', 'zone-1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mailbox-1', 'user-1', 'domain-1', 'owner', 1);
		INSERT INTO calendar_events (id, user_id, mailbox_id, title, attendees, starts_at, ends_at, created_at, updated_at)
			VALUES ('evt-1', 'user-1', 'mailbox-1', 'Planning', '[]', 1893456000, 1893459600, 1, 1);
	`);
	const env = {
		DB: database,
		KITE_RUNTIME: "node",
		APP_URL: ORIGIN,
		BUCKET: { get: async () => null, put: async () => {}, delete: async () => {}, head: async () => null },
		OUTBOUND_QUEUE: { send: async () => {} },
	};
	globalThis.__kiteNodeEnv = env;
	lib.clearModuleStateCache();
	t.after(() => {
		delete globalThis.__kiteNodeEnv;
		delete globalThis.__testCookies;
		lib.clearModuleStateCache();
	});
	return { database, env };
}

async function appToken(env, scopes) {
	const now = new Date();
	const client = await lib.registerClient(env, { name: "Kite for Mac", redirectUris: [REDIRECT] }, now);
	const code = await lib.createAuthorizationCode(
		env,
		{
			clientId: client.id,
			userId: "user-1",
			redirectUri: REDIRECT,
			redirectUriSent: true,
			codeChallenge: CHALLENGE,
			resource: APP,
			scopes,
			mailboxIds: [],
		},
		now,
	);
	const tokens = await lib.exchangeAuthorizationCode(
		env,
		{
			clientId: client.id,
			code,
			redirectUri: REDIRECT,
			codeVerifier: VERIFIER,
			resource: APP,
		},
		now,
	);
	return tokens.access_token;
}

/** A native app's request: its token, no cookie, no Origin. */
const asApp = (token, method, path, body) =>
	new Request(`${ORIGIN}${path}`, {
		method,
		headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
		...(body ? { body: JSON.stringify(body) } : {}),
	});

const params = (values) => ({ params: Promise.resolve(values) });

const newEvent = (overrides = {}) => ({
	title: "Launch",
	startsAt: "2030-01-02T10:00:00.000Z",
	endsAt: "2030-01-02T11:00:00.000Z",
	...overrides,
});

test("Calendar: an app reads with calendar:read, writes with calendar:write, and is refused without them", async (t) => {
	const { database, env } = await fixture(t);
	const mailOnly = await appToken(env, ["mail:read"]);
	const reader = await appToken(env, ["mail:read", "calendar:read"]);
	const writer = await appToken(env, ["mail:read", "calendar:read", "calendar:write"]);

	const refused = await events.GET(asApp(mailOnly, "GET", "/api/calendar/events?start=2030-01-01T00:00:00Z"), {});
	assert.equal(refused.status, 403);
	assert.match(refused.headers.get("WWW-Authenticate"), /error="insufficient_scope", scope="calendar:read"/);
	const bogus = await events.GET(asApp("kite_at_nope", "GET", "/api/calendar/events"), {});
	assert.equal(bogus.status, 401);
	assert.match(bogus.headers.get("WWW-Authenticate"), /error="invalid_token"/);

	const listed = await events.GET(asApp(reader, "GET", "/api/calendar/events?start=2029-12-31T00:00:00Z"), {});
	assert.equal(listed.status, 200);
	assert.deepEqual(
		(await listed.json()).events.map((row) => row.id),
		["evt-1"],
	);
	assert.equal((await events.POST(asApp(reader, "POST", "/api/calendar/events", newEvent()), {})).status, 403);

	const created = await events.POST(asApp(writer, "POST", "/api/calendar/events", newEvent()), {});
	assert.equal(created.status, 200, await created.clone().text());
	const { event: saved } = await created.json();
	const changed = await event.PATCH(
		asApp(writer, "PATCH", `/api/calendar/events/${saved.id}`, newEvent({ title: "Launch day" })),
		params({ eventId: saved.id }),
	);
	assert.equal(changed.status, 200, await changed.clone().text());
	const removed = await event.DELETE(
		asApp(writer, "DELETE", `/api/calendar/events/${saved.id}`),
		params({ eventId: saved.id }),
	);
	assert.equal(removed.status, 200);
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 1);
});

test("Calendar: an app mails invitations only with mail:send, and nothing is saved when it may not", async (t) => {
	const { database, env } = await fixture(t);
	const writer = await appToken(env, ["mail:read", "calendar:read", "calendar:write"]);
	const invite = newEvent({ attendees: ["guest@x.test"], mailboxId: "mailbox-1" });
	const refused = await events.POST(asApp(writer, "POST", "/api/calendar/events", invite), {});
	assert.equal(refused.status, 403);
	assert.match((await refused.json()).error, /mail send permission/);
	const update = await event.PATCH(
		asApp(writer, "PATCH", "/api/calendar/events/evt-1", { ...invite, from: "owner@example.com" }),
		params({ eventId: "evt-1" }),
	);
	assert.equal(update.status, 403);
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM calendar_events").get().n, 1);
	assert.equal(database.db.prepare("SELECT attendees FROM calendar_events WHERE id = 'evt-1'").get().attendees, "[]");
	// The principal decides: an app needs mail:send (any mailbox its user can open), a session may, a key needs send.
	const app = (scopes) => ({ key: null, app: { keyId: "k", scopes } });
	assert.equal(lib.calendarKeyCanSendInvitations(app(["mail:read", "calendar:write"]), "mailbox-1"), false);
	assert.equal(lib.calendarKeyCanSendInvitations(app(["mail:read", "mail:send", "calendar:write"]), "mailbox-1"), true);
	assert.equal(lib.calendarKeyCanSendInvitations(app(["mail:read", "mail:send", "calendar:write"]), null), false);
	assert.equal(lib.calendarKeyCanSendInvitations({ key: null, app: null }, "mailbox-1"), true);
	const key = (scopes, mailboxIds) => ({ key: { scopes, mailboxIds }, app: null });
	assert.equal(lib.calendarKeyCanSendInvitations(key(["calendar:write"], null), "mailbox-1"), false);
	assert.equal(lib.calendarKeyCanSendInvitations(key(["send"], ["mailbox-2"]), "mailbox-1"), false);
	assert.equal(lib.calendarKeyCanSendInvitations(key(["send"], ["mailbox-1"]), "mailbox-1"), true);
});

test("Calendar: the routes answer an app 404 while Calendar is off, as for a missing event", async (t) => {
	const { database, env } = await fixture(t);
	const reader = await appToken(env, ["mail:read", "calendar:read"]);
	database.db.exec("UPDATE module_settings SET enabled = 0 WHERE module_id = 'calendar'");
	lib.clearModuleStateCache();
	const response = await events.GET(asApp(reader, "GET", "/api/calendar/events"), {});
	assert.equal(response.status, 404);
});

test("Drive: an app lists with drive:read, makes and changes folders with drive:write", async (t) => {
	const { database, env } = await fixture(t);
	const mailOnly = await appToken(env, ["mail:read"]);
	const reader = await appToken(env, ["mail:read", "drive:read"]);
	const writer = await appToken(env, ["mail:read", "drive:read", "drive:write"]);

	const refused = await items.GET(asApp(mailOnly, "GET", "/api/drive/items"), {});
	assert.equal(refused.status, 403);
	assert.match(refused.headers.get("WWW-Authenticate"), /scope="drive:read"/);
	assert.equal((await items.GET(asApp(reader, "GET", "/api/drive/items"), {})).status, 200);
	assert.equal((await folders.POST(asApp(reader, "POST", "/api/drive/folders", { name: "Plans" }), {})).status, 403);

	const created = await folders.POST(asApp(writer, "POST", "/api/drive/folders", { name: "Plans" }), {});
	assert.equal(created.status, 201, await created.clone().text());
	const id = database.db.prepare("SELECT id FROM drive_items WHERE name = 'Plans'").get().id;
	const listing = await (await items.GET(asApp(reader, "GET", "/api/drive/items"), {})).json();
	assert.ok(JSON.stringify(listing).includes(id));
	const details = await item.GET(asApp(reader, "GET", `/api/drive/items/${id}`), params({ id }));
	assert.equal(details.status, 200);
	assert.equal(
		(await item.PATCH(asApp(reader, "PATCH", `/api/drive/items/${id}`, { name: "X" }), params({ id }))).status,
		403,
	);
	const renamed = await item.PATCH(
		asApp(writer, "PATCH", `/api/drive/items/${id}`, { name: "Roadmap" }),
		params({ id }),
	);
	assert.equal(renamed.status, 200, await renamed.clone().text());
	assert.equal(database.db.prepare("SELECT name FROM drive_items WHERE id = ?").get(id).name, "Roadmap");
});

test("Drive: an app never reaches the admin settings or linked folders, and saves attachments to Drive only", async (t) => {
	const { env } = await fixture(t);
	const writer = await appToken(env, ["mail:read", "drive:read", "drive:write"]);
	// The admin user's own app still gets 401: those routes take a session only.
	assert.equal((await settings.GET(asApp(writer, "GET", "/api/drive/settings"), {})).status, 401);
	assert.equal((await mounts.GET(asApp(writer, "GET", "/api/drive/mounts"), {})).status, 401);
	const toMount = await save.POST(
		asApp(writer, "POST", "/api/drive/attachments/att-1/save", { mountId: "mnt-1" }),
		params({ id: "att-1" }),
	);
	assert.equal(toMount.status, 403);
	assert.match((await toMount.json()).error, /browser/);
});

test("Drive: a cookie session keeps its origin check, an app token needs none", async (t) => {
	const { env } = await fixture(t);
	globalThis.__testCookies = { ep_session: await lib.createSession(env, "user-1") };
	const cookie = (headers) =>
		new Request(`${ORIGIN}/api/drive/folders`, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body: JSON.stringify({ name: "From the web" }),
		});
	assert.equal((await folders.POST(cookie({}), {})).status, 403);
	assert.equal((await folders.POST(cookie({ Origin: "https://evil.test" }), {})).status, 403);
	assert.equal((await folders.POST(cookie({ Origin: ORIGIN }), {})).status, 201);
	assert.equal((await items.GET(new Request(`${ORIGIN}/api/drive/items`), {})).status, 200);
	delete globalThis.__testCookies;
	assert.equal((await items.GET(new Request(`${ORIGIN}/api/drive/items`), {})).status, 401);
});
