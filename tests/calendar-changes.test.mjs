import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

/**
 * The calendar change log and idempotent writes (B9 of the macOS plan, migration 0118): the real routes, triggers,
 * pruning and restore on a migrated SQLite database, called with a native app's token. Only the request's cookies
 * (`next/headers`) and the invitation mail are stubs; the mail stub records what would have been sent.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundleDirectory = makeBundleDirectory("kite-calendar-changes-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));

const stubs = {
	name: "calendar-changes-stubs",
	setup(builder) {
		builder.onResolve({ filter: /^next\/headers$/ }, (args) => ({ path: args.path, namespace: "stub-headers" }));
		builder.onLoad({ filter: /.*/, namespace: "stub-headers" }, () => ({
			contents: `
				export async function cookies() { return { get: () => undefined }; }
				export async function headers() { return new Headers(); }`,
			loader: "js",
		}));
		builder.onResolve({ filter: /^@\/lib\/calendar\/invitation-mail$/ }, (args) => ({
			path: args.path,
			namespace: "stub-invitations",
		}));
		builder.onLoad({ filter: /.*/, namespace: "stub-invitations" }, () => ({
			contents: `
				export async function listedAttendees() { return []; }
				export function listedAttendeesBody() { return {}; }
				export async function sendInvitationMail(user, mail) { globalThis.__invitations.push({ kind: mail.kind, id: mail.event.id }); }`,
			loader: "js",
		}));
	},
};

const entry = join(bundleDirectory, "lib-entry.ts");
writeFileSync(
	entry,
	[
		`export { SqliteDatabase } from ${JSON.stringify(join(root, "server/runtime/sqlite-database.ts"))};`,
		`export { applyMigrations } from ${JSON.stringify(join(root, "server/runtime/migrate.ts"))};`,
		`export { registerClient, createAuthorizationCode, exchangeAuthorizationCode } from ${JSON.stringify(join(root, "src/lib/mcp/oauth/service.ts"))};`,
		`export { clearModuleStateCache } from ${JSON.stringify(join(root, "src/lib/modules/state.ts"))};`,
		`export { pruneCalendarChanges } from ${JSON.stringify(join(root, "src/lib/maintenance/pruning.ts"))};`,
		`export { exportDatabaseRecords, restoreDatabaseRecords } from ${JSON.stringify(join(root, "src/lib/backups/export.ts"))};`,
		`export { freezeLegacySeriesTimeZone } from ${JSON.stringify(join(root, "src/lib/calendar/time-zone.ts"))};`,
		`export * from ${JSON.stringify(join(root, "src/lib/calendar/changes-utils.ts"))};`,
	].join("\n"),
);

await build({
	entryPoints: {
		lib: entry,
		events: join(root, "src/app/api/calendar/events/route.ts"),
		event: join(root, "src/app/api/calendar/events/[eventId]/route.ts"),
		changes: join(root, "src/app/api/calendar/changes/route.ts"),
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
const changes = await load("changes");

for (const level of ["info", "warn", "error"]) console[level] = () => {};

const ORIGIN = "https://kite.test";
const APP = `${ORIGIN}/app`;
const REDIRECT = "net.midego.kite:/oauth";
// RFC 7636 Appendix B.
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const HOUR = 3_600_000;
// A weekly series from 2030-01-07 10:00 UTC (a Monday), for an hour.
const SERIES_START = Date.UTC(2030, 0, 7, 10);

/**
 * Holds the first `requests` reads of a series (`ownEvent`: one event by id and user) until all of them were made, so
 * requests sent together each read the series before any of them writes, as two devices can. The local store reads
 * synchronously, so without this one request would always finish before the next got that far.
 */
function seriesReadBarrier(database, requests) {
	const prepare = database.prepare.bind(database);
	const waiting = [];
	const arrive = () =>
		new Promise((resolve) => {
			waiting.push(resolve);
			if (waiting.length === requests) for (const release of waiting) release();
		});
	const wrap = (statement, gated) => {
		const bind = statement.bind.bind(statement);
		statement.bind = (...values) => wrap(bind(...values), gated);
		if (gated)
			for (const name of ["first", "all", "raw"]) {
				const read = statement[name].bind(statement);
				statement[name] = async (...args) => {
					if (waiting.length < requests) await arrive();
					return read(...args);
				};
			}
		return statement;
	};
	database.prepare = (sql) =>
		wrap(
			prepare(sql),
			/^select .* from "calendar_events" where \("calendar_events"."id" = \? and "calendar_events"."user_id" = \?\)/.test(
				sql,
			),
		);
}

async function fixture(t, { concurrent = 0 } = {}) {
	const database = new lib.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await lib.applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at)
			VALUES ('user-1', 'owner@example.com', 'hash', 'Owner', 'admin', 1, 1),
			('user-2', 'other@example.com', 'hash', 'Other', 'user', 0, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('domain-1', 'user-1', 'example.com', 'zone-1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mailbox-1', 'user-1', 'domain-1', 'owner', 1);
		INSERT INTO calendar_events (id, user_id, mailbox_id, title, attendees, repeat, starts_at, ends_at, created_at, updated_at)
			VALUES ('evt-series', 'user-1', 'mailbox-1', 'Standup', '["guest@x.test"]', 'weekly', ${SERIES_START / 1000}, ${(SERIES_START + HOUR) / 1000}, 1, 1),
			('evt-other', 'user-2', NULL, 'Not yours', '[]', 'none', 1893456000, 1893459600, 1, 1);
	`);
	const notices = [];
	const env = {
		DB: database,
		KITE_RUNTIME: "node",
		APP_URL: ORIGIN,
		BUCKET: { get: async () => null, put: async () => {}, delete: async () => {}, head: async () => null },
		OUTBOUND_QUEUE: { send: async () => {} },
		REALTIME: {
			getByName: (userId) => ({
				fetch: async (url, init) => {
					notices.push({ userId, url, payload: JSON.parse(init.body) });
					return new Response(null, { status: 204 });
				},
			}),
		},
	};
	globalThis.__kiteNodeEnv = env;
	globalThis.__invitations = [];
	lib.clearModuleStateCache();
	t.after(() => {
		delete globalThis.__kiteNodeEnv;
		delete globalThis.__invitations;
		lib.clearModuleStateCache();
	});
	const scopes = ["mail:read", "mail:send", "calendar:read", "calendar:write"];
	let token = await appToken(env, scopes);
	if (concurrent) seriesReadBarrier(database, concurrent);
	const call = async (handler, method, path, body, eventId) => {
		const response = await handler(
			new Request(`${ORIGIN}${path}`, {
				method,
				headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
				...(body ? { body: JSON.stringify(body) } : {}),
			}),
			eventId === undefined ? {} : { params: Promise.resolve({ eventId }) },
		);
		return { status: response.status, body: await response.json() };
	};
	const api = {
		// A restore signs apps out (their grants are not in a backup); the app signs in again.
		signIn: async () => {
			token = await appToken(env, scopes);
		},
		create: (body) => call(events.POST, "POST", "/api/calendar/events", body),
		patch: (id, body) => call(event.PATCH, "PATCH", `/api/calendar/events/${encodeURIComponent(id)}`, body, id),
		remove: (id, body) => call(event.DELETE, "DELETE", `/api/calendar/events/${encodeURIComponent(id)}`, body, id),
		changes: (since) =>
			call(
				changes.GET,
				"GET",
				`/api/calendar/changes${since === undefined ? "" : `?since=${encodeURIComponent(since)}`}`,
			),
	};
	const row = (id) => database.db.prepare("SELECT * FROM calendar_events WHERE id = ?").get(id);
	const count = () => database.db.prepare("SELECT count(*) AS n FROM calendar_events").get().n;
	return { database, env, api, row, count, notices };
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
		{ clientId: client.id, code, redirectUri: REDIRECT, codeVerifier: VERIFIER, resource: APP },
		now,
	);
	return tokens.access_token;
}

const clientId = (suffix) => `evt_${suffix.padEnd(21, "x")}`;
const newEvent = (overrides = {}) => ({
	title: "Launch",
	startsAt: "2030-01-02T10:00:00.000Z",
	endsAt: "2030-01-02T11:00:00.000Z",
	...overrides,
});
const at = (time) => new Date(time).toISOString();
const occurrenceOf = (time) => `evt-series@${time}`;

test("client ids and states have one shape, and a page of the log names each event once", () => {
	assert.equal(lib.isClientEventId(`evt_${"a".repeat(21)}`), true);
	assert.equal(lib.isClientEventId(`evt_${"A-_9".repeat(9)}`), true);
	for (const bad of [
		`evt_${"a".repeat(20)}`,
		`evt_${"a".repeat(37)}`,
		`evt_${"a".repeat(20)}@1`,
		`ev_${"a".repeat(21)}`,
		7,
	])
		assert.equal(lib.isClientEventId(bad), false, String(bad));
	const state = lib.formatCalendarState("0123456789abcdef", 42);
	assert.deepEqual(lib.parseCalendarState(state), { epoch: "0123456789abcdef", seq: 42 });
	for (const bad of ["0123456789abcdef", "0123456789abcdef-", "0123456789abcdef-01", "XYZ-1", `${"0".repeat(16)}--1`])
		assert.equal(lib.parseCalendarState(bad), null, bad);
	const head = { epoch: "e".repeat(16), headSeq: 10, prunedSeq: 4 };
	assert.equal(lib.canCalculateChanges({ epoch: "e".repeat(16), seq: 4 }, head), true);
	assert.equal(lib.canCalculateChanges({ epoch: "e".repeat(16), seq: 3 }, head), false);
	assert.equal(lib.canCalculateChanges({ epoch: "e".repeat(16), seq: 11 }, head), false);
	assert.equal(lib.canCalculateChanges({ epoch: "f".repeat(16), seq: 5 }, head), false);
	const rows = [
		{ seq: 5, eventId: "a" },
		{ seq: 6, eventId: "b" },
		{ seq: 7, eventId: "a" },
	];
	assert.deepEqual(lib.planChangesPage(rows, 9, 3), { eventIds: ["a", "b"], seq: 9, hasMore: false });
	assert.deepEqual(lib.planChangesPage(rows, 9, 2), { eventIds: ["a", "b"], seq: 6, hasMore: true });
	assert.deepEqual(lib.planChangesPage([], 9), { eventIds: [], seq: 9, hasMore: false });
});

test("the change log answers what changed and what went away since a state, one page at a time", async (t) => {
	const { database, api } = await fixture(t);
	const start = await api.changes();
	assert.equal(start.status, 200);
	assert.deepEqual(start.body.changed, []);
	assert.equal(start.body.hasMore, false);

	const created = await api.create(newEvent({ id: clientId("created") }));
	assert.equal(created.status, 200);
	await api.patch(
		"evt-series",
		newEvent({ title: "Standup, renamed", startsAt: at(SERIES_START), endsAt: at(SERIES_START + HOUR) }),
	);
	// Another user's change is not in this user's log.
	database.db.exec("UPDATE calendar_events SET title = 'Still not yours' WHERE id = 'evt-other'");
	const first = await api.changes(start.body.state);
	assert.equal(first.status, 200);
	assert.deepEqual(first.body.changed.map((row) => row.id).sort(), ["evt-series", clientId("created")]);
	assert.equal(first.body.changed.find((row) => row.id === "evt-series").title, "Standup, renamed");
	assert.deepEqual(first.body.removed, []);

	await api.remove(clientId("created"));
	const second = await api.changes(first.body.state);
	assert.deepEqual(second.body.changed, []);
	assert.deepEqual(second.body.removed, [clientId("created")]);
	// Nothing new: the same answer, and a state that moved with the log.
	const quiet = await api.changes(second.body.state);
	assert.deepEqual([quiet.body.changed, quiet.body.removed, quiet.body.hasMore], [[], [], false]);

	// More than a page: the app reads again from the state it was given until hasMore is false.
	const insert = database.db.prepare(
		"INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, created_at, updated_at) VALUES (?, 'user-1', 'Bulk', 1893456000, 1893459600, 1, 1)",
	);
	for (let index = 0; index < lib.CALENDAR_CHANGES_PAGE + 20; index++) insert.run(`evt-bulk-${index}`);
	const page = await api.changes(quiet.body.state);
	assert.equal(page.body.hasMore, true);
	assert.equal(page.body.changed.length, lib.CALENDAR_CHANGES_PAGE);
	const rest = await api.changes(page.body.state);
	assert.equal(rest.body.hasMore, false);
	assert.equal(rest.body.changed.length, 20);

	assert.equal((await api.changes("not-a-state")).status, 400);
	const otherEpoch = await api.changes(`${"0".repeat(16)}-1`);
	assert.equal(otherEpoch.status, 410);
	assert.equal(otherEpoch.body.code, "cannotCalculateChanges");
	const ahead = await api.changes(lib.formatCalendarState(rest.body.state.split("-")[0], 10_000_000));
	assert.equal(ahead.status, 410);
});

test("pruning ends states older than the log, and a restore ends every state", async (t) => {
	const { database, env, api } = await fixture(t);
	const start = await api.changes();
	await api.create(newEvent());
	const now = await api.changes(start.body.state);
	assert.equal(now.status, 200);

	// Thirty days later the rows are gone and so is the state from before them; the newest state still works.
	assert.ok((await lib.pruneCalendarChanges(env, new Date(Date.now() + 31 * 86_400_000))) >= 2);
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM calendar_changes").get().n, 0);
	assert.equal((await api.changes(start.body.state)).status, 410);
	assert.equal((await api.changes(now.body.state)).status, 200);

	// The change log is not in a backup, and restoring one gives the log a new epoch.
	const document = await lib.exportDatabaseRecords(database);
	const tables = Object.keys(JSON.parse(new TextDecoder().decode(document)).tables ?? {});
	assert.ok(!tables.includes("calendar_changes") && !tables.includes("calendar_change_state"), tables.join());
	await lib.restoreDatabaseRecords(database, document);
	lib.clearModuleStateCache();
	await api.signIn();
	assert.equal((await api.changes(now.body.state)).status, 410);
	const after = await api.changes();
	assert.equal(after.status, 200);
	assert.notEqual(after.body.state.split("-")[0], now.body.state.split("-")[0]);
});

test("a retried create answers the event it made, sends no second invitation, and another user's id is refused", async (t) => {
	const { api, count, row } = await fixture(t);
	const body = newEvent({ id: clientId("invite"), attendees: ["guest@x.test"], mailboxId: "mailbox-1" });
	const first = await api.create(body);
	assert.equal(first.status, 200);
	assert.equal(first.body.event.id, clientId("invite"));
	assert.equal(first.body.replayed, undefined);
	const again = await api.create({ ...body, title: "Changed while offline" });
	assert.equal(again.status, 200);
	assert.equal(again.body.replayed, true);
	assert.equal(again.body.event.title, "Launch");
	assert.deepEqual(globalThis.__invitations, [{ kind: "invitation", id: clientId("invite") }]);
	assert.equal(count(), 3);

	// Not a client id (here another user's server-made id): refused before anything is looked up.
	const invalid = await api.create(newEvent({ id: "evt-other" }));
	assert.equal(invalid.status, 400);
	assert.equal(invalid.body.code, "INVALID_ID");
	assert.equal(row("evt-other").title, "Not yours");
});

test("an id another user holds answers 409 ID_TAKEN and writes nothing", async (t) => {
	const { database, api, count } = await fixture(t);
	const theirs = clientId("theirs");
	database.db.exec(
		`INSERT INTO calendar_events (id, user_id, title, starts_at, ends_at, created_at, updated_at) VALUES ('${theirs}', 'user-2', 'Theirs', 1893456000, 1893459600, 1, 1)`,
	);
	const before = count();
	const created = await api.create(newEvent({ id: theirs }));
	assert.equal(created.status, 409);
	assert.equal(created.body.code, "ID_TAKEN");
	const split = await api.patch(occurrenceOf(SERIES_START + 7 * 86_400_000), {
		...newEvent({ startsAt: at(SERIES_START + 7 * 86_400_000), endsAt: at(SERIES_START + 7 * 86_400_000 + HOUR) }),
		newId: theirs,
	});
	assert.equal(split.status, 409);
	assert.equal(split.body.code, "ID_TAKEN");
	assert.equal(count(), before);
	assert.equal(database.db.prepare("SELECT title FROM calendar_events WHERE id = ?").get(theirs).title, "Theirs");
	const bad = await api.patch("evt-series", { ...newEvent(), newId: "evt_short" });
	assert.equal(bad.status, 400);
	assert.equal(bad.body.code, "INVALID_ID");
});

test("a split takes the client's id, writes both rows, and a retry answers it before every other check", async (t) => {
	const { api, row, count } = await fixture(t);
	const second = SERIES_START + 7 * 86_400_000;
	const body = {
		...newEvent({ title: "Standup, later", startsAt: at(second), endsAt: at(second + HOUR) }),
		newId: clientId("split"),
	};
	const split = await api.patch(occurrenceOf(second), body);
	assert.equal(split.status, 200);
	assert.equal(split.body.ok, true);
	assert.deepEqual(
		split.body.changed.map((changed) => changed.id),
		[clientId("split"), "evt-series"],
	);
	assert.equal(row(clientId("split")).title, "Standup, later");
	assert.equal(row("evt-series").repeat_until, second / 1000);
	// The series now ends at the split, so the checks would answer 404: the client's id is looked at first.
	const retry = await api.patch(occurrenceOf(second), body);
	assert.equal(retry.status, 200);
	assert.equal(retry.body.replayed, true);
	assert.deepEqual(
		retry.body.changed.map((changed) => changed.id),
		[clientId("split"), "evt-series"],
	);
	assert.equal(count(), 3);
	const gone = await api.patch(occurrenceOf(second), { ...body, newId: clientId("split2") });
	assert.equal(gone.status, 404);
	assert.equal(gone.body.code, "OCCURRENCE_GONE");
});

test("only this occurrence: a future one moves into a row of its own, a retry is safe, and DELETE excludes one", async (t) => {
	const { api, row, count } = await fixture(t);
	const third = SERIES_START + 14 * 86_400_000;
	const body = {
		...newEvent({ title: "Standup, moved", startsAt: at(third + 2 * HOUR), endsAt: at(third + 3 * HOUR) }),
		scope: "occurrence",
		newId: clientId("moved"),
		attendees: ["guest@x.test"],
		from: "owner@example.com",
	};
	const moved = await api.patch(occurrenceOf(third), body);
	assert.equal(moved.status, 200, JSON.stringify(moved.body));
	assert.deepEqual(
		moved.body.changed.map((changed) => changed.id),
		[clientId("moved"), "evt-series"],
	);
	assert.equal(row(clientId("moved")).repeat, "none");
	assert.equal(row(clientId("moved")).starts_at, (third + 2 * HOUR) / 1000);
	assert.deepEqual(JSON.parse(row("evt-series").excluded_occurrences), [third]);
	assert.equal(row("evt-series").repeat_until, null);
	assert.deepEqual(globalThis.__invitations, [{ kind: "update", id: clientId("moved") }]);
	const retry = await api.patch(occurrenceOf(third), body);
	assert.equal(retry.status, 200);
	assert.equal(retry.body.replayed, true);
	assert.equal(count(), 3);
	assert.equal(globalThis.__invitations.length, 1);
	// The same time with another id: it was moved already.
	assert.equal((await api.patch(occurrenceOf(third), { ...body, newId: clientId("moved2") })).status, 409);

	const fourth = SERIES_START + 21 * 86_400_000;
	const removed = await api.remove(occurrenceOf(fourth), { scope: "occurrence" });
	assert.equal(removed.status, 200);
	assert.deepEqual(
		removed.body.changed.map((changed) => changed.id),
		["evt-series"],
	);
	assert.deepEqual(JSON.parse(row("evt-series").excluded_occurrences), [third, fourth]);
	const again = await api.remove(occurrenceOf(fourth), { scope: "occurrence" });
	assert.equal(again.status, 200);
	assert.equal(again.body.replayed, true);
	assert.deepEqual(JSON.parse(row("evt-series").excluded_occurrences), [third, fourth]);
	assert.equal((await api.remove("evt-series", { scope: "occurrence" })).status, 400);
	assert.equal((await api.remove(occurrenceOf(fourth), { scope: "some" })).status, 400);
});

test("moving an occurrence to the past still works for the web, and the 404s say what is gone", async (t) => {
	const { api, row, count } = await fixture(t);
	const second = SERIES_START + 7 * 86_400_000;
	const future = await api.patch(occurrenceOf(second), {
		...newEvent({ startsAt: at(second), endsAt: at(second + HOUR) }),
		moveOccurrenceToPast: true,
	});
	assert.equal(future.status, 400);
	const past = await api.patch(occurrenceOf(second), {
		...newEvent({ startsAt: "2020-01-02T10:00:00.000Z", endsAt: "2020-01-02T11:00:00.000Z" }),
		moveOccurrenceToPast: true,
	});
	assert.equal(past.status, 200);
	assert.equal(past.body.ok, true);
	assert.equal(count(), 3);
	assert.deepEqual(JSON.parse(row("evt-series").excluded_occurrences), [second]);

	const missing = await api.patch("evt-nope", newEvent());
	assert.deepEqual([missing.status, missing.body.code], [404, "EVENT_NOT_FOUND"]);
	const theirs = await api.remove("evt-other");
	assert.deepEqual([theirs.status, theirs.body.code], [404, "EVENT_NOT_FOUND"]);
	const before = await api.remove(occurrenceOf(SERIES_START - 7 * 86_400_000));
	assert.deepEqual([before.status, before.body.code], [404, "OCCURRENCE_GONE"]);

	// This and following: the series ends there, and a retry finds that part gone.
	const cut = await api.remove(occurrenceOf(second + 7 * 86_400_000));
	assert.equal(cut.status, 200);
	assert.deepEqual(
		cut.body.changed.map((changed) => changed.id),
		["evt-series"],
	);
	const cutAgain = await api.remove(occurrenceOf(second + 7 * 86_400_000));
	assert.deepEqual([cutAgain.status, cutAgain.body.code], [404, "OCCURRENCE_GONE"]);
	const whole = await api.remove("evt-series", {});
	assert.deepEqual(whole.body, { ok: true, changed: [], removed: ["evt-series"] });
	const wholeAgain = await api.remove("evt-series", {});
	assert.deepEqual([wholeAgain.status, wholeAgain.body.code], [404, "EVENT_NOT_FOUND"]);
});

test("every calendar write tells the user's tabs and apps that the calendar changed", async (t) => {
	const { api, notices, database } = await fixture(t);
	const changed = () =>
		notices.filter((notice) => notice.payload.type === "module_changed" && notice.payload.moduleId === "calendar");
	await api.create(newEvent());
	assert.deepEqual(
		changed().map((notice) => notice.userId),
		["user-1"],
	);
	await api.remove("evt-series", {});
	assert.equal(changed().length, 2);
	// The time zone freeze writes without webhooks, and tells only when it froze something.
	database.db.exec(
		"INSERT INTO calendar_events (id, user_id, title, repeat, starts_at, ends_at, created_at, updated_at) VALUES ('evt-legacy', 'user-2', 'Legacy', 'daily', 1893456000, 1893459600, 1, 1)",
	);
	await lib.freezeLegacySeriesTimeZone(globalThis.__kiteNodeEnv, "user-2", "Europe/Amsterdam");
	await lib.freezeLegacySeriesTimeZone(globalThis.__kiteNodeEnv, "user-2", "Europe/Amsterdam");
	assert.deepEqual(
		changed().map((notice) => notice.userId),
		["user-1", "user-1", "user-2"],
	);
});

test("concurrent only-this operations on one series keep every exclusion", async (t) => {
	const { api, row, count } = await fixture(t, { concurrent: 3 });
	const week = 7 * 86_400_000;
	const [second, third, fourth] = [SERIES_START + week, SERIES_START + 2 * week, SERIES_START + 3 * week];
	const moveBody = {
		...newEvent({ title: "Moved", startsAt: at(fourth + HOUR), endsAt: at(fourth + 2 * HOUR) }),
		scope: "occurrence",
		newId: clientId("moved"),
	};
	// Two devices at once: each reads the series before either writes.
	const answers = await Promise.all([
		api.remove(occurrenceOf(second), { scope: "occurrence" }),
		api.remove(occurrenceOf(third), { scope: "occurrence" }),
		api.patch(occurrenceOf(fourth), moveBody),
	]);
	assert.deepEqual(
		answers.map((answer) => answer.status),
		[200, 200, 200],
	);
	assert.deepEqual(JSON.parse(row("evt-series").excluded_occurrences).sort(), [second, third, fourth]);
	assert.equal(row(clientId("moved")).title, "Moved");
	assert.equal(count(), 3);
	// The series each answer carries is the stored one, with what the others excluded too.
	const moved = answers[2].body.changed.find((changed) => changed.id === "evt-series");
	assert.ok(JSON.parse(moved.excludedOccurrences).includes(fourth));
});

test("one occurrence moved twice at once is moved once", async (t) => {
	const { api, row, count } = await fixture(t, { concurrent: 2 });
	const second = SERIES_START + 7 * 86_400_000;
	const body = (suffix) => ({
		...newEvent({ startsAt: at(second + HOUR), endsAt: at(second + 2 * HOUR) }),
		scope: "occurrence",
		newId: clientId(suffix),
	});
	const answers = await Promise.all([
		api.patch(occurrenceOf(second), body("one")),
		api.patch(occurrenceOf(second), body("two")),
	]);
	assert.deepEqual(answers.map((answer) => answer.status).sort(), [200, 409]);
	assert.equal(count(), 3);
	assert.deepEqual(JSON.parse(row("evt-series").excluded_occurrences), [second]);
});

test("identical retries at once of a split or an occurrence answer replayed, not an error", async (t) => {
	const { api, row, count } = await fixture(t, { concurrent: 2 });
	const week = 7 * 86_400_000;
	const second = SERIES_START + week;
	const occurrence = {
		...newEvent({ startsAt: at(second + HOUR), endsAt: at(second + 2 * HOUR) }),
		scope: "occurrence",
		newId: clientId("moved"),
	};
	const moved = await Promise.all([
		api.patch(occurrenceOf(second), occurrence),
		api.patch(occurrenceOf(second), occurrence),
	]);
	assert.deepEqual(
		moved.map((answer) => answer.status),
		[200, 200],
	);
	assert.deepEqual(moved.map((answer) => answer.body.replayed === true).sort(), [false, true]);
	assert.equal(count(), 3);
	assert.deepEqual(JSON.parse(row("evt-series").excluded_occurrences), [second]);

	const fourth = SERIES_START + 3 * week;
	const split = {
		...newEvent({ title: "Later", startsAt: at(fourth), endsAt: at(fourth + HOUR) }),
		newId: clientId("split"),
	};
	const splits = await Promise.all([api.patch(occurrenceOf(fourth), split), api.patch(occurrenceOf(fourth), split)]);
	assert.deepEqual(
		splits.map((answer) => answer.status),
		[200, 200],
	);
	assert.deepEqual(splits.map((answer) => answer.body.replayed === true).sort(), [false, true]);
	assert.equal(count(), 4);
	assert.equal(row("evt-series").repeat_until, fourth / 1000);

	// Two different splits at the same point at once: one new series, and the other finds nothing left to split.
	const third = SERIES_START + 2 * week;
	const other = (suffix) => ({
		...newEvent({ startsAt: at(third), endsAt: at(third + HOUR) }),
		newId: clientId(suffix),
	});
	const racing = await Promise.all([
		api.patch(occurrenceOf(third), other("a")),
		api.patch(occurrenceOf(third), other("b")),
	]);
	assert.deepEqual(racing.map((answer) => answer.status).sort(), [200, 404]);
	assert.equal(racing.find((answer) => answer.status === 404).body.code, "OCCURRENCE_GONE");
	assert.equal(count(), 5);
});
