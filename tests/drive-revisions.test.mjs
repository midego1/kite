import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { copyMigrationsBefore } from "./support/module-database.mjs";

/**
 * Drive's revision counters (B10 of the macOS plan, migration 0119): who each write raises, the weak ETag and 304 of
 * `GET /api/drive/items` called with a native app's token, `module_changed` for Drive, the rename hook, a restore and
 * a database from before the migration. Only the request's cookies (`next/headers`) are a stub.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundleDirectory = makeBundleDirectory("kite-drive-revisions-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));

const stubs = {
	name: "drive-revisions-stubs",
	setup(builder) {
		builder.onResolve({ filter: /^next\/headers$/ }, (args) => ({ path: args.path, namespace: "stub-headers" }));
		builder.onLoad({ filter: /.*/, namespace: "stub-headers" }, () => ({
			contents: `
				export async function cookies() { return { get: () => undefined }; }
				export async function headers() { return new Headers(); }`,
			loader: "js",
		}));
	},
};

const entry = join(bundleDirectory, "lib-entry.ts");
const source = (path) => JSON.stringify(join(root, path));
writeFileSync(
	entry,
	[
		`export { SqliteDatabase } from ${source("server/runtime/sqlite-database.ts")};`,
		`export { applyMigrations } from ${source("server/runtime/migrate.ts")};`,
		`export { FileBucket } from ${source("server/runtime/file-bucket.ts")};`,
		`export { registerClient, createAuthorizationCode, exchangeAuthorizationCode } from ${source("src/lib/mcp/oauth/service.ts")};`,
		`export { clearModuleStateCache } from ${source("src/lib/modules/state.ts")};`,
		`export { exportDatabaseRecords, prepareDatabaseRestore, restoreDatabaseRecords } from ${source("src/lib/backups/export.ts")};`,
		`export { executeDatabaseRestore } from ${source("src/lib/backups/restore-engine.ts")};`,
		`export { RestoreBatchWriter } from ${source("src/lib/backups/restore-writer.ts")};`,
		`export { driveListingResponse } from ${source("src/lib/drive/listing-response.ts")};`,
		`export { createFolder, updateItem, bulkItems, deleteItemForever } from ${source("src/lib/drive/items.ts")};`,
		`export { addShare, removeShare } from ${source("src/lib/drive/shares.ts")};`,
		`export { createLink, revokeLink } from ${source("src/lib/drive/links.ts")};`,
		`export { startUpload, abortUpload } from ${source("src/lib/drive/uploads.ts")};`,
		`export { purgeDrive } from ${source("src/lib/drive/retention.ts")};`,
		`export { answerDrive } from ${source("src/lib/drive/errors.ts")};`,
		`export { bumpDriveRevisions, writeDriveChange } from ${source("src/lib/drive/revisions.ts")};`,
		`export * from ${source("src/lib/drive/revision-utils.ts")};`,
		`export { updateAccountCredentials } from ${source("src/app/api/accounts/[id]/utils.ts")};`,
		`export { syncPersonalIdentity } from ${source("src/lib/profile/sync.ts")};`,
		`export { getDb } from ${source("src/db/index.ts")};`,
		`export { createSession } from ${source("src/lib/auth/session.ts")};`,
	].join("\n"),
);

await build({
	entryPoints: { lib: entry, items: join(root, "src/app/api/drive/items/route.ts") },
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
const items = await load("items");

for (const level of ["info", "warn", "error"]) console[level] = () => {};

const ORIGIN = "https://kite.test";
const APP = `${ORIGIN}/app`;
const REDIRECT = "net.midego.kite:/oauth";
// RFC 7636 Appendix B.
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

const OWNER = { id: "owner", email: "owner@example.com", name: "Owner", role: "admin", isPrimaryAdmin: true };
const MEMBER = { id: "member", email: "member@example.com", name: "Member", role: "user", isPrimaryAdmin: false };
const USERS = ["owner", "member", "viewer", "stranger"];

let bucketCount = 0;

async function fixture(t, { migrations = join(root, "drizzle/migrations") } = {}) {
	const database = new lib.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await lib.applyMigrations(database, migrations);
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES
			('owner', 'owner@example.com', 'hash', 'Owner', 'admin', 1, 1),
			('member', 'member@example.com', 'hash', 'Member', 'user', 0, 1),
			('viewer', 'viewer@example.com', 'hash', 'Viewer', 'user', 0, 1),
			('stranger', 'stranger@example.com', 'hash', 'Stranger', 'user', 0, 1);
		INSERT INTO drive_items (id, owner_id, parent_id, kind, name, size, status, store_id, object_key, created_at, updated_at) VALUES
			('plans', 'owner', NULL, 'folder', 'Plans', 0, 'ready', NULL, NULL, 100, 100),
			('q1', 'owner', 'plans', 'folder', 'Q1', 0, 'ready', NULL, NULL, 101, 101),
			('report', 'owner', 'q1', 'file', 'report.pdf', 10, 'ready', 'default', 'drive/report', 102, 102),
			('other', 'owner', NULL, 'folder', 'Other', 0, 'ready', NULL, NULL, 103, 103),
			('loose', 'owner', NULL, 'file', 'loose.txt', 5, 'ready', 'default', 'drive/loose', 104, 104),
			('theirs', 'stranger', NULL, 'folder', 'Theirs', 0, 'ready', NULL, NULL, 105, 105);
		INSERT INTO drive_shares (id, item_id, user_id, role, created_by_user_id, created_at) VALUES
			('share-plans', 'plans', 'member', 'view', 'owner', 1),
			('share-other', 'other', 'viewer', 'view', 'owner', 1);
	`);
	const notices = [];
	const env = {
		DB: database,
		KITE_RUNTIME: "node",
		APP_URL: ORIGIN,
		BUCKET: new lib.FileBucket(join(bundleDirectory, `bucket-${++bucketCount}`)),
		REALTIME: {
			getByName: (userId) => ({
				fetch: async (_url, init) => {
					notices.push({ userId, payload: JSON.parse(init.body) });
					return new Response(null, { status: 204 });
				},
			}),
		},
	};
	globalThis.__kiteNodeEnv = env;
	lib.clearModuleStateCache();
	t.after(() => {
		delete globalThis.__kiteNodeEnv;
		lib.clearModuleStateCache();
	});
	const tokens = {};
	const list = async (userId, query = "", ifNoneMatch) => {
		tokens[userId] ??= await appToken(env, userId);
		const response = await items.GET(
			new Request(`${ORIGIN}/api/drive/items${query}`, {
				headers: {
					Authorization: `Bearer ${tokens[userId]}`,
					...(ifNoneMatch ? { "If-None-Match": ifNoneMatch } : {}),
				},
			}),
			{},
		);
		const text = await response.text();
		return {
			status: response.status,
			etag: response.headers.get("etag"),
			cacheControl: response.headers.get("cache-control"),
			body: text ? JSON.parse(text) : null,
		};
	};
	const revisions = () =>
		Object.fromEntries(
			USERS.map((id) => [
				id,
				database.db.prepare("SELECT revision FROM drive_revisions WHERE user_id = ?").get(id)?.revision ?? 0,
			]),
		);
	/** Who the last write raised, compared with `before`, and who got a Drive notice since the last call. */
	let seen = 0;
	const raisedSince = (before) => {
		const now = revisions();
		return USERS.filter((id) => now[id] > before[id]);
	};
	const noticed = () => {
		const fresh = notices.slice(seen);
		seen = notices.length;
		assert.ok(fresh.every((notice) => notice.payload.type === "module_changed" && notice.payload.moduleId === "drive"));
		return [...new Set(fresh.map((notice) => notice.userId))].sort();
	};
	const run = (operation) => lib.answerDrive(env, operation);
	return {
		database,
		env,
		list,
		revisions,
		raisedSince,
		noticed,
		run,
		signOut: () => {
			for (const key of Object.keys(tokens)) delete tokens[key];
		},
	};
}

async function appToken(env, userId) {
	const now = new Date();
	const client = await lib.registerClient(env, { name: "Kite for Mac", redirectUris: [REDIRECT] }, now);
	const code = await lib.createAuthorizationCode(
		env,
		{
			clientId: client.id,
			userId,
			redirectUri: REDIRECT,
			redirectUriSent: true,
			codeChallenge: CHALLENGE,
			resource: APP,
			scopes: ["mail:read", "drive:read", "drive:write"],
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

/** Runs `write` and answers who it raised, checking that exactly they were told. */
async function raisedBy(f, write) {
	f.noticed();
	const before = f.revisions();
	const answer = await write();
	if (answer && typeof answer.status === "number") assert.ok(answer.status < 300, JSON.stringify(answer.body));
	const raised = f.raisedSince(before);
	assert.deepEqual(f.noticed(), [...raised].sort(), "module_changed goes to exactly the users raised");
	return raised.sort();
}

test("a listing carries a weak ETag and answers 304 to it, per query, without listing again", async (t) => {
	const f = await fixture(t);
	const first = await f.list("owner");
	assert.equal(first.status, 200);
	assert.match(first.etag, /^W\/"[0-9a-f]{32}"$/);
	assert.equal(first.cacheControl, "private, no-cache");
	assert.deepEqual(
		first.body.items.map((item) => item.id),
		["loose", "other", "plans"],
	);
	const again = await f.list("owner", "", first.etag);
	assert.equal(again.status, 304);
	assert.equal(again.etag, first.etag);
	assert.equal(again.body, null);
	// The weak comparison: the opaque tag alone, in a list, or `*`.
	assert.equal((await f.list("owner", "", first.etag.slice(2))).status, 304);
	assert.equal((await f.list("owner", "", `W/"nope", ${first.etag}`)).status, 304);
	assert.equal((await f.list("owner", "", "*")).status, 304);
	assert.equal((await f.list("owner", "", 'W/"nope"')).status, 200);
	// A comma inside a quoted tag is part of the tag, not a list holding `*`.
	assert.equal((await f.list("owner", "", '"a,*,b"')).status, 200);
	// Each view, folder and page size has its own tag, and each user.
	const folder = await f.list("owner", "?parent=plans");
	assert.notEqual(folder.etag, first.etag);
	assert.equal((await f.list("owner", "?parent=plans", first.etag)).status, 200);
	assert.notEqual((await f.list("member", "?parent=plans")).etag, folder.etag);
	// A refusal carries no tag.
	const missing = await f.list("owner", "?parent=nowhere");
	assert.equal(missing.status, 404);
	assert.equal(missing.etag, null);
	// `*` names no answer, so it answers 304 only once the listing succeeded: a refusal stays a refusal.
	assert.equal((await f.list("owner", "?parent=nowhere", "*")).status, 404);
	assert.equal((await f.list("member", "?parent=other", "*")).status, 404);
});

test("an app's limit asks for 1 to 500 rows a page; anything else is refused, and a browser ignores it", async (t) => {
	const f = await fixture(t);
	const two = await f.list("owner", "?limit=2");
	assert.equal(two.status, 200);
	assert.equal(two.body.items.length, 2);
	assert.ok(two.body.nextCursor);
	const rest = await f.list("owner", `?limit=2&cursor=${two.body.nextCursor}`);
	assert.deepEqual(
		rest.body.items.map((item) => item.id),
		["plans"],
	);
	assert.equal(rest.body.nextCursor, null);
	assert.equal((await f.list("owner", "?limit=500")).status, 200);
	for (const bad of ["0", "501", "-1", "1.5", "ten", "99999"])
		assert.equal((await f.list("owner", `?limit=${bad}`)).status, 400, bad);
	// A browser session never asked for a page size: it still lists 100 rows and refuses nothing.
	const session = await lib.createSession(f.env, "owner");
	const page = await items.GET(
		new Request(`${ORIGIN}/api/drive/items?limit=2`, { headers: { Authorization: `Bearer ${session}` } }),
		{},
	);
	assert.equal(page.status, 200);
	assert.equal((await page.json()).items.length, 3);
	const refused = await items.GET(
		new Request(`${ORIGIN}/api/drive/items?limit=ten`, { headers: { Authorization: `Bearer ${session}` } }),
		{},
	);
	assert.equal(refused.status, 200);
	assert.equal(lib.parseDriveLimit(null, 100), 100);
	assert.equal(lib.parseDriveLimit("", 100), 100);
	assert.equal(lib.parseDriveLimit("500", 100), 500);
});

test("each write raises the owner and the share holders on the chain, and only them", async (t) => {
	const f = await fixture(t);
	// A folder inside Plans: the owner and the member, who holds a share on Plans; not the viewer or the stranger.
	assert.deepEqual(
		await raisedBy(f, () => f.run(() => lib.createFolder(f.env, OWNER, { name: "Drafts", parentId: "q1" }))),
		["member", "owner"],
	);
	// A rename in Other reaches its share holder, the viewer.
	assert.deepEqual(await raisedBy(f, () => f.run(() => lib.updateItem(f.env, OWNER, "loose", { name: "notes.txt" }))), [
		"owner",
	]);
	assert.deepEqual(await raisedBy(f, () => f.run(() => lib.updateItem(f.env, OWNER, "other", { name: "Elsewhere" }))), [
		"owner",
		"viewer",
	]);
	// A move from Plans into Other: the member sees it leave, the viewer sees it arrive.
	assert.deepEqual(
		await raisedBy(f, () => f.run(() => lib.updateItem(f.env, OWNER, "report", { parentId: "other" }))),
		["member", "owner", "viewer"],
	);
	// The same in bulk, back again.
	assert.deepEqual(
		await raisedBy(f, () =>
			f.run(() => lib.bulkItems(f.env, OWNER, { ids: ["report"], action: "move", parentId: "q1" })),
		),
		["member", "owner", "viewer"],
	);
	// The stranger's own Drive raises the stranger only.
	assert.deepEqual(
		await raisedBy(f, () =>
			f.run(() => lib.createFolder(f.env, { ...OWNER, id: "stranger" }, { name: "Mine", parentId: "theirs" })),
		),
		["stranger"],
	);
});

test("trashing a folder raises whoever holds a share below it, and delete forever whoever saw it", async (t) => {
	const f = await fixture(t);
	f.database.db.exec(
		"INSERT INTO drive_shares (id, item_id, user_id, role, created_by_user_id, created_at) VALUES ('share-q1', 'q1', 'viewer', 'view', 'owner', 1)",
	);
	const shared = await f.list("viewer", "?view=shared");
	assert.deepEqual(
		shared.body.items.map((item) => item.id),
		["other", "q1"],
	);
	// Trashing Plans hides Q1 from the viewer's "Shared with me", though the viewer has no share on Plans.
	assert.deepEqual(
		await raisedBy(f, () => f.run(() => lib.bulkItems(f.env, OWNER, { ids: ["plans"], action: "trash" }))),
		["member", "owner", "viewer"],
	);
	const after = await f.list("viewer", "?view=shared", shared.etag);
	assert.equal(after.status, 200);
	assert.deepEqual(
		after.body.items.map((item) => item.id),
		["other"],
	);
	assert.deepEqual(
		await raisedBy(f, () => f.run(() => lib.bulkItems(f.env, OWNER, { ids: ["plans"], action: "restore" }))),
		["member", "owner", "viewer"],
	);
	await f.run(() => lib.bulkItems(f.env, OWNER, { ids: ["plans"], action: "trash" }));
	// The rows and their shares are gone afterwards, so who saw them is read before the delete.
	assert.deepEqual(await raisedBy(f, () => f.run(() => lib.deleteItemForever(f.env, OWNER, "plans"))), [
		"member",
		"owner",
		"viewer",
	]);
	assert.equal(f.database.db.prepare("SELECT count(*) AS n FROM drive_items WHERE id = 'report'").get().n, 0);
});

test("the daily purge raises whoever saw what it deletes", async (t) => {
	const f = await fixture(t);
	f.database.db.exec("UPDATE drive_items SET trashed_at = 1 WHERE id = 'q1'");
	assert.deepEqual(await raisedBy(f, () => lib.purgeDrive(f.env, new Date("2026-06-01T00:00:00Z"))), [
		"member",
		"owner",
	]);
});

test("sharing raises the user who gains or loses the share; links raise the item's audience", async (t) => {
	const f = await fixture(t);
	assert.deepEqual(
		await raisedBy(f, () => f.run(() => lib.addShare(f.env, OWNER, "loose", { userId: "viewer", role: "view" }))),
		["owner", "viewer"],
	);
	const shareId = f.database.db.prepare("SELECT id FROM drive_shares WHERE item_id = 'loose'").get().id;
	assert.deepEqual(await raisedBy(f, () => f.run(() => lib.removeShare(f.env, OWNER, "loose", shareId))), [
		"owner",
		"viewer",
	]);
	const created = await f.run(() => lib.createLink(f.env, OWNER, "q1", { expiresInDays: 7 }, ORIGIN));
	assert.equal(created.status, 201);
	assert.deepEqual(f.noticed(), ["member", "owner"]);
	assert.deepEqual(await raisedBy(f, () => f.run(() => lib.revokeLink(f.env, OWNER, created.body.link.id))), [
		"member",
		"owner",
	]);
});

test("a link expiring changes the tag without a write", async (t) => {
	const f = await fixture(t);
	const link = await f.run(() => lib.createLink(f.env, OWNER, "loose", { expiresInDays: 1 }, ORIGIN));
	const before = await f.list("owner");
	assert.equal(before.body.items.find((item) => item.id === "loose").shared, true);
	// Time passes: the link is past its expiry, and nothing was written.
	f.database.db
		.prepare("UPDATE drive_links SET expires_at = ? WHERE id = ?")
		.run(Math.floor(Date.now() / 1000) - 1, link.body.link.id);
	const after = await f.list("owner", "", before.etag);
	assert.equal(after.status, 200);
	assert.equal(after.body.items.find((item) => item.id === "loose").shared, false);
});

test("only links the user's lists can show move the tag when they expire", async (t) => {
	const f = await fixture(t);
	const soon = Math.floor(Date.now() / 1000) + 600;
	const addLink = (id, itemId, createdBy) =>
		f.database.db
			.prepare(
				"INSERT INTO drive_links (id, item_id, token_hash, expires_at, created_by_user_id, created_at) VALUES (?, ?, ?, ?, ?, 1)",
			)
			.run(id, itemId, `hash-${id}`, soon, createdBy);
	const owner = await f.list("owner");
	const member = await f.list("member", "?view=shared");
	// A link in a Drive that shares nothing with the owner (written here without a raise) leaves the owner's tag alone.
	addLink("theirs-link", "theirs", "stranger");
	assert.equal((await f.list("owner", "", owner.etag)).status, 304);
	assert.equal((await f.list("member", "?view=shared", member.etag)).status, 304);
	// A link in the Drive of an owner who shared something with the member moves the member's tag too.
	addLink("loose-link", "loose", "owner");
	assert.equal((await f.list("owner", "", owner.etag)).status, 200);
	assert.equal((await f.list("member", "?view=shared", member.etag)).status, 200);
	assert.equal((await f.list("stranger")).status, 200);
});

test("an upload raises its owner when it reserves, finishes or is cancelled, and the usage moves the tag", async (t) => {
	const f = await fixture(t);
	const before = await f.list("owner");
	let id;
	assert.deepEqual(
		await raisedBy(f, async () => {
			const started = await f.run(() =>
				lib.startUpload(f.env, OWNER, { name: "big.bin", size: 10, contentType: "application/octet-stream" }),
			);
			id = started.body.id;
			return started;
		}),
		["owner"],
	);
	const reserved = await f.list("owner", "", before.etag);
	assert.equal(reserved.status, 200);
	assert.equal(reserved.body.usage.used, before.body.usage.used + 10);
	assert.deepEqual(await raisedBy(f, () => f.run(() => lib.abortUpload(f.env, OWNER, id))), ["owner"]);
	// An upload into a folder shared with edit rights counts against the folder's owner.
	f.database.db.exec("UPDATE drive_shares SET role = 'edit' WHERE id = 'share-plans'");
	assert.deepEqual(
		await raisedBy(f, () =>
			f.run(() =>
				lib.startUpload(f.env, MEMBER, { name: "x.bin", size: 3, contentType: "text/plain", parentId: "plans" }),
			),
		),
		["owner"],
	);
	// An empty file is stored at once and listed.
	assert.deepEqual(
		await raisedBy(f, () =>
			f.run(() => lib.startUpload(f.env, OWNER, { name: "empty.txt", size: 0, contentType: "text/plain" })),
		),
		["owner"],
	);
	// An admin quota change moves the owner's tag without any raise.
	const tagged = await f.list("owner");
	f.database.db.exec("INSERT INTO drive_user_quotas (user_id, quota_bytes, updated_at) VALUES ('owner', 1000000, 1)");
	assert.equal((await f.list("owner", "", tagged.etag)).status, 200);
});

test("a new name or address raises everyone who sees it on a shared item", async (t) => {
	const f = await fixture(t);
	const db = lib.getDb(f.env);
	const shared = await f.list("member", "?view=shared");
	assert.equal(shared.body.items[0].ownerName, "Owner");
	const before = f.revisions();
	f.noticed();
	await lib.updateAccountCredentials(db, "owner", { name: "Owner Renamed", password: null });
	// The lifecycle hook raises the owner and everyone with a share on one of the owner's items.
	assert.deepEqual(f.raisedSince(before).sort(), ["member", "owner", "viewer"]);
	assert.deepEqual(f.noticed(), ["member", "owner", "viewer"]);
	const after = await f.list("member", "?view=shared", shared.etag);
	assert.equal(after.status, 200);
	assert.equal(after.body.items[0].ownerName, "Owner Renamed");
	// The same name again raises nobody; a new sign-in address does.
	const same = f.revisions();
	await lib.updateAccountCredentials(db, "owner", { name: "Owner Renamed", password: null });
	assert.deepEqual(f.raisedSince(same), []);
	await lib.updateAccountCredentials(db, "owner", { name: "Owner Renamed", email: "Boss@Example.com", password: null });
	assert.deepEqual(f.raisedSince(same).sort(), ["member", "owner", "viewer"]);
	// The profile's own sync (the name of the primary mailbox) does the same.
	const synced = f.revisions();
	await lib.syncPersonalIdentity(db, { userId: "owner", name: "Owner Again", avatarKey: null });
	assert.deepEqual(f.raisedSince(synced).sort(), ["member", "owner", "viewer"]);
	// A new picture alone changes no list.
	const pictured = f.revisions();
	await lib.syncPersonalIdentity(db, { userId: "owner", name: "Owner Again", avatarKey: "avatars/new" });
	assert.deepEqual(f.raisedSince(pictured), []);
});

test("a restore gives the revisions a new epoch, so no tag from before it matches", async (t) => {
	const f = await fixture(t);
	const before = await f.list("owner");
	const document = await lib.exportDatabaseRecords(f.database);
	const tables = Object.keys(JSON.parse(new TextDecoder().decode(document)).tables ?? {});
	assert.ok(!tables.includes("drive_revisions") && !tables.includes("drive_revision_state"), tables.join());
	await lib.restoreDatabaseRecords(f.database, document);
	lib.clearModuleStateCache();
	f.signOut();
	const after = await f.list("owner", "", before.etag);
	assert.equal(after.status, 200);
	assert.notEqual(after.etag, before.etag);
});

test("a listing taken while a restore runs call after call never matches once it is done", async (t) => {
	const f = await fixture(t);
	// The listing as an app sees it, without the token (a restore signs apps out part way).
	const shared = { view: "shared", parentId: null, query: "", types: [], foldersOnly: false, cursor: null, limit: 100 };
	const listShared = async (etag) => {
		const response = await lib.driveListingResponse(
			f.env,
			MEMBER,
			shared,
			new Request(`${ORIGIN}/api/drive/items?view=shared`, { headers: etag ? { "If-None-Match": etag } : {} }),
			{ clientId: "app" },
		);
		return {
			status: response.status,
			etag: response.headers.get("etag"),
			body: response.status === 200 ? await response.json() : null,
		};
	};
	const document = await lib.exportDatabaseRecords(f.database);
	const prepared = await lib.prepareDatabaseRestore(f.database, document);
	let from;
	let calls = 0;
	let during;
	do {
		// Every call stops after one statement, so the deletes and each table's rows commit apart.
		const writer = new lib.RestoreBatchWriter(f.database, { maxStatements: 1, maxBytes: 500_000 });
		from = await lib.executeDatabaseRestore(f.database, prepared, { writer, from, deadline: 0 });
		calls++;
		const present = (table) => f.database.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
		if (!during && from && present("drive_shares") === 0 && present("drive_items") > 0) {
			const listed = await listShared();
			if (listed.status === 200) during = listed;
		}
	} while (from && calls < 5000);
	assert.equal(from, null);
	lib.clearModuleStateCache();
	assert.ok(during, "a listing was taken between the restore's segments");
	assert.deepEqual(during.body.items, []);
	const after = await listShared(during.etag);
	assert.equal(after.status, 200);
	assert.deepEqual(
		after.body.items.map((item) => item.id),
		["plans"],
	);
});

test("a browser session gets the listing exactly as before: no tag, no cache headers, never 304", async (t) => {
	const f = await fixture(t);
	const query = { view: "my", parentId: null, query: "", types: [], foldersOnly: false, cursor: null, limit: 100 };
	const request = (headers = {}) => new Request(`${ORIGIN}/api/drive/items`, { headers });
	const session = await lib.driveListingResponse(f.env, OWNER, query, request(), null);
	assert.equal(session.status, 200);
	assert.equal(session.headers.get("etag"), null);
	assert.equal(session.headers.get("cache-control"), null);
	const app = await lib.driveListingResponse(f.env, OWNER, query, request(), { clientId: "app" });
	const etag = app.headers.get("etag");
	assert.ok(etag);
	assert.equal(
		(await lib.driveListingResponse(f.env, OWNER, query, request({ "If-None-Match": etag }), null)).status,
		200,
	);
	assert.equal(
		(await lib.driveListingResponse(f.env, OWNER, query, request({ "If-None-Match": etag }), { clientId: "app" }))
			.status,
		304,
	);
});

test("a write and its raise are one batch: a failing write raises nobody", async (t) => {
	const f = await fixture(t);
	const before = f.revisions();
	f.noticed();
	// A write that works, then one that fails, with a raise before and after them: none of it may stay.
	const rename = {
		toSQL: () => ({ sql: "UPDATE drive_items SET name = ? WHERE id = ?", params: ["Renamed", "plans"] }),
	};
	const broken = { toSQL: () => ({ sql: "INSERT INTO drive_items (id) VALUES ('broken')", params: [] }) };
	await assert.rejects(lib.writeDriveChange(f.env, [rename, broken], { items: ["plans"], before: true }));
	assert.equal(f.database.db.prepare("SELECT name FROM drive_items WHERE id = 'plans'").get().name, "Plans");
	assert.deepEqual(f.raisedSince(before), []);
	assert.deepEqual(f.noticed(), []);
	// The same writes without the failing one go through, and raise the item's audience once each side.
	await lib.writeDriveChange(f.env, [rename], { items: ["plans"], before: true });
	assert.equal(f.database.db.prepare("SELECT name FROM drive_items WHERE id = 'plans'").get().name, "Renamed");
	assert.deepEqual(f.raisedSince(before), ["owner", "member"]);
	assert.deepEqual(f.noticed(), ["member", "owner"]);
});

test("before migration 0119 the tag digests the page itself, and a write still tells the apps", async (t) => {
	const migrations = copyMigrationsBefore(makeBundleDirectory("kite-drive-revisions-before-"), 119);
	const f = await fixture(t, { migrations });
	const first = await f.list("owner");
	assert.equal(first.status, 200);
	assert.match(first.etag, /^W\/"[0-9a-f]{32}"$/);
	assert.equal((await f.list("owner", "", first.etag)).status, 304);
	f.noticed();
	const created = await f.run(() => lib.createFolder(f.env, OWNER, { name: "New", parentId: null }));
	assert.equal(created.status, 201);
	assert.deepEqual(f.noticed(), ["owner"]);
	assert.equal((await f.list("owner", "", first.etag)).status, 200);
});

test("the tag helpers follow RFC 9110's weak comparison", () => {
	const tag = lib.weakEtag("abc");
	assert.equal(tag, 'W/"abc"');
	assert.equal(lib.ifNoneMatchHits(null, tag), false);
	assert.equal(lib.ifNoneMatchHits("", tag), false);
	assert.equal(lib.ifNoneMatchHits('"abc"', tag), true);
	assert.equal(lib.ifNoneMatchHits(' W/"x" ,W/"abc"', tag), true);
	assert.equal(lib.ifNoneMatchHits('W/"abcd"', tag), false);
	assert.equal(lib.ifNoneMatchHits("*", tag), false, "a wildcard is the listing's to answer");
	assert.deepEqual(lib.parseIfNoneMatch(" * "), { any: true, tags: [] });
	assert.deepEqual(lib.parseIfNoneMatch('"a,*,b"'), { any: false, tags: ['"a,*,b"'] });
	assert.deepEqual(lib.parseIfNoneMatch('W/"x", "y,z"'), { any: false, tags: ['"x"', '"y,z"'] });
	assert.deepEqual(lib.driveRevisionUsers(["a", "b"], ["b", "c"], ["", "d", null], ["e"]), ["a", "b", "c", "d", "e"]);
	const base = { query: "?view=my", user: "u", usage: { used: 1, limit: null } };
	assert.notEqual(
		lib.driveListingTagSource({ ...base, epoch: "e", revision: 1, nextLinkExpiry: null }),
		lib.driveListingTagSource({ ...base, epoch: "e", revision: 2, nextLinkExpiry: null }),
	);
	assert.notEqual(
		lib.driveListingTagSource({ ...base, body: "{}" }),
		lib.driveListingTagSource({ ...base, usage: { used: 1, limit: 5 }, body: "{}" }),
	);
});
