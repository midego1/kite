import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

// Creating or changing an event whose invitations would go to an address on the user's bounce and complaint list
// answers 409 SUPPRESSED_RECIPIENT before anything is written: no event row, no change, no webhook, no mail.
// The routes, the module host and the list lookup are the real ones; only sign-in and the webhook fan-out are stubs.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundleDirectory = makeBundleDirectory("kite-calendar-suppressed-guests-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));

const stubs = {
	name: "calendar-route-stubs",
	setup(builder) {
		builder.onResolve({ filter: /^@\/lib\/calendar\/(api-auth|webhook-events)$/ }, (args) => ({
			path: args.path,
			namespace: "stub",
		}));
		builder.onLoad({ filter: /api-auth$/, namespace: "stub" }, () => ({
			contents: `
				export async function authorizeCalendarRequest() {
					return { user: globalThis.__calendarTestUser, key: null, error: null };
				}
				export function calendarKeyCanSendInvitations() { return true; }`,
			loader: "js",
		}));
		builder.onLoad({ filter: /webhook-events$/, namespace: "stub" }, () => ({
			contents: `export async function emitCalendarWrites(user, writes) { globalThis.__calendarWrites.push(...writes); }`,
			loader: "js",
		}));
	},
};

/** Automatic reading is not under test; the real scheduler would pull in the whole agent. */
const stubAgentSchedule = {
	name: "stub-agent-schedule",
	setup(builder) {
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

await build({
	entryPoints: {
		create: join(root, "src/app/api/calendar/events/route.ts"),
		update: join(root, "src/app/api/calendar/events/[eventId]/route.ts"),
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
	plugins: [stubs, stubAgentSchedule],
	alias: {
		"next/server": "next/server.js",
		"next/headers": "next/headers.js",
		"next/navigation": "next/navigation.js",
		"cloudflare:workers": "./server/runtime/cloudflare-workers.ts",
	},
	logLevel: "silent",
});
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
		`,
		resolveDir: root,
		sourcefile: "calendar-suppressed-guests-db.ts",
	},
	outfile: join(bundleDirectory, "db.mjs"),
	bundle: true,
	absWorkingDir: root,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
const { POST } = await import(pathToFileURL(join(bundleDirectory, "create.mjs")).href);
const { PATCH } = await import(pathToFileURL(join(bundleDirectory, "update.mjs")).href);
const { SqliteDatabase, applyMigrations } = await import(pathToFileURL(join(bundleDirectory, "db.mjs")).href);

for (const level of ["info", "warn", "error"]) console[level] = () => {};

async function setup(t) {
	const directory = mkdtempSync(join(tmpdir(), "kite-calendar-suppressed-guests-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const database = new SqliteDatabase(join(directory, "kite.sqlite"));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle", "migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at)
			VALUES ('owner', 'owner@one.test', 'hash', 'Owner', 'admin', 1, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, sending_enabled, created_at)
			VALUES ('one', 'owner', 'one.test', 'zone', 'active', 'cloudflare', 1, 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb', 'owner', 'one', 'owner', 1);
		INSERT INTO email_suppressions (id, user_id, address, reason, created_at, updated_at)
			VALUES ('sup-1', 'owner', 'gone@x.test', 'bounce', 1, 1);
		INSERT INTO calendar_events (id, user_id, mailbox_id, title, attendees, starts_at, ends_at, created_at, updated_at)
			VALUES ('evt-1', 'owner', 'mb', 'Planning', '[]', 1893456000, 1893459600, 1, 1);
	`);
	const sent = [];
	globalThis.__kiteNodeEnv = {
		DB: database,
		KITE_RUNTIME: "node",
		EMAIL: { send: async (message) => (sent.push(message), { messageId: "<sent@one.test>" }) },
		OUTBOUND_QUEUE: { send: async () => {} },
		BUCKET: { get: async () => null, put: async () => {}, delete: async () => {} },
	};
	globalThis.__calendarTestUser = {
		id: "owner",
		email: "owner@one.test",
		role: "admin",
		isPrimaryAdmin: true,
		timeZone: "UTC",
	};
	globalThis.__calendarWrites = [];
	t.after(() => {
		delete globalThis.__kiteNodeEnv;
		delete globalThis.__calendarTestUser;
		delete globalThis.__calendarWrites;
	});
	const events = () =>
		database.db.prepare("SELECT id, title, attendees, updated_at FROM calendar_events ORDER BY id").all();
	return { database, sent, events };
}

const json = (method, path, body) =>
	new Request(`http://localhost${path}`, {
		method,
		headers: { "Content-Type": "application/json", Origin: "http://localhost" },
		body: JSON.stringify(body),
	});

const event = (overrides = {}) => ({
	title: "Launch",
	startsAt: "2030-01-02T10:00:00.000Z",
	endsAt: "2030-01-02T11:00:00.000Z",
	attendees: ["ok@x.test", "Gone@X.test"],
	...overrides,
});

async function expectRefusal(response) {
	assert.equal(response.status, 409);
	const body = await response.json();
	assert.equal(body.code, "SUPPRESSED_RECIPIENT");
	assert.deepEqual(body.addresses, ["gone@x.test"]);
	assert.match(body.error, /gone@x\.test has bounced or reported your mail as spam before/);
}

test("creating an event that would invite a listed guest is refused and saves nothing", async (t) => {
	const f = await setup(t);
	const before = f.events();
	await expectRefusal(await POST(json("POST", "/api/calendar/events", event({ mailboxId: "mb" })), {}));
	assert.deepEqual(f.events(), before, "no event row");
	assert.deepEqual(globalThis.__calendarWrites, [], "no webhook");
	assert.equal(f.sent.length, 0, "no invitation");

	// Without a mailbox no invitation goes out, so the same guest list saves.
	const saved = await POST(json("POST", "/api/calendar/events", event()), {});
	assert.equal(saved.status, 200);
	assert.equal(f.events().length, before.length + 1);
	assert.deepEqual(
		globalThis.__calendarWrites.map(([kind]) => kind),
		["created"],
	);
});

test("changing an event so it would invite a listed guest is refused and changes nothing", async (t) => {
	const f = await setup(t);
	const before = f.events();
	const params = { params: Promise.resolve({ eventId: "evt-1" }) };
	const update = (overrides) => PATCH(json("PATCH", "/api/calendar/events/evt-1", event(overrides)), params);

	await expectRefusal(await update({ from: "owner@one.test" }));
	// Moving one occurrence of a series to the past is refused the same way, before its copy is written.
	await expectRefusal(await update({ from: "owner@one.test", moveOccurrenceToPast: true }));
	assert.deepEqual(f.events(), before, "no update, no insert");
	assert.deepEqual(globalThis.__calendarWrites, [], "no webhook");
	assert.equal(f.sent.length, 0, "no invitation");

	// Without a From address no invitation goes out, so the same change saves.
	const saved = await update({});
	assert.equal(saved.status, 200);
	assert.equal(f.events()[0].title, "Launch");
	assert.deepEqual(
		globalThis.__calendarWrites.map(([kind]) => kind),
		["updated"],
	);
});
