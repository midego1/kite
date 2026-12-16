import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

/**
 * Save to Drive with a client id (S1 of the macOS plan): `POST /api/drive/attachments/[id]/save` with `id` makes the
 * file under that id, so the Mac app can send it again after a lost answer or a timeout without making a second copy.
 * The real save on a migrated SQLite database and a file bucket.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundleDirectory = makeBundleDirectory("kite-drive-attachment-save-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));

const entry = join(bundleDirectory, "lib-entry.ts");
const source = (path) => JSON.stringify(join(root, path));
writeFileSync(
	entry,
	[
		`export { SqliteDatabase } from ${source("server/runtime/sqlite-database.ts")};`,
		`export { applyMigrations } from ${source("server/runtime/migrate.ts")};`,
		`export { FileBucket } from ${source("server/runtime/file-bucket.ts")};`,
		`export { saveAttachmentToDrive } from ${source("src/lib/drive/attachments.ts")};`,
		`export { answerDrive } from ${source("src/lib/drive/errors.ts")};`,
		`export * from ${source("src/lib/drive/save-claim-utils.ts")};`,
	].join("\n"),
);

await build({
	entryPoints: { lib: entry },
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
	alias: {
		"next/server": "next/server.js",
		"next/headers": "next/headers.js",
		"next/navigation": "next/navigation.js",
		"cloudflare:workers": "./server/runtime/cloudflare-workers.ts",
	},
	logLevel: "silent",
});
const lib = await import(pathToFileURL(join(bundleDirectory, "lib.mjs")).href);

for (const level of ["info", "warn", "error"]) console[level] = () => {};

const OWNER = { id: "owner", email: "owner@example.com", name: "Owner", role: "user", isPrimaryAdmin: false };
const STRANGER = {
	id: "stranger",
	email: "stranger@example.com",
	name: "Stranger",
	role: "user",
	isPrimaryAdmin: false,
};
const CLIENT_ID = "drv_mac0123456789abcdefghijkl";
/** `SAVE_TAKEOVER_MS`: how long an unfinished copy is waited for before a retry starts it again. */
const TAKEOVER_MS = 10 * 60_000;

let bucketCount = 0;

async function fixture(t) {
	const database = new lib.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await lib.applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, created_at) VALUES
			('owner', 'owner@example.com', 'hash', 'Owner', 1),
			('stranger', 'stranger@example.com', 'hash', 'Stranger', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES
			('domain-1', 'owner', 'example.com', 'zone-1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES
			('mailbox-a', 'owner', 'domain-1', 'me', 'personal', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, text_body, status, created_at)
			VALUES ('message-1', 'owner', 'mailbox-a', 'inbound', 'ada@example.org', 'me@example.com', 'Plans', 'Hi', 'received', 1);
	`);
	const env = {
		DB: database,
		KITE_RUNTIME: "node",
		BUCKET: new lib.FileBucket(join(bundleDirectory, `bucket-${++bucketCount}`)),
	};
	globalThis.__kiteNodeEnv = env;
	t.after(() => delete globalThis.__kiteNodeEnv);
	const attach = async (id, filename = "plan.pdf", contentType = "application/pdf") => {
		const key = `attachments/message-1/${id}`;
		const bytes = new TextEncoder().encode(`%PDF-1.4 ${id}`);
		await env.BUCKET.put(key, bytes, { httpMetadata: { contentType } });
		database.db
			.prepare(
				`INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, storage, created_at)
				 VALUES (?, 'message-1', ?, ?, ?, ?, 'object', 1)`,
			)
			.run(id, filename, contentType, bytes.byteLength, key);
	};
	await attach("attachment-1");
	await attach("attachment-2", "other.pdf");
	const save = (attachmentId, body, user = OWNER) =>
		lib.answerDrive(env, () => lib.saveAttachmentToDrive(env, user, attachmentId, body));
	const files = () =>
		database.db
			.prepare("SELECT id, status, source_attachment_id AS source FROM drive_items WHERE kind = 'file' ORDER BY id")
			.all()
			.map((row) => ({ ...row }));
	return { database, env, save, files };
}

test("a save with the app's id makes the file under it and answers that file again to a retry", async (t) => {
	const { save, files } = await fixture(t);
	const first = await save("attachment-1", { parentId: null, id: CLIENT_ID });
	assert.equal(first.status, 201);
	assert.equal(first.body.item.id, CLIENT_ID);
	assert.equal(first.body.replayed, undefined);
	const again = await save("attachment-1", { parentId: null, id: CLIENT_ID });
	assert.equal(again.status, 200);
	assert.equal(again.body.replayed, true);
	assert.equal(again.body.item.id, CLIENT_ID);
	assert.equal(again.body.item.name, "plan.pdf");
	assert.deepEqual(files(), [{ id: CLIENT_ID, status: "ready", source: "attachment-1" }], "one copy");
});

test("a retry while the first copy is still running waits; a copy stopped long ago is made again", async (t) => {
	const { database, save, files } = await fixture(t);
	// The first request reserved its row and is still copying (or was stopped mid-copy).
	const reserved = Math.floor(Date.now() / 1000) - 30;
	database.db
		.prepare(
			`INSERT INTO drive_items (id, owner_id, parent_id, kind, name, size, content_type, store_id, object_key, status,
				source_attachment_id, created_at, updated_at)
			 VALUES (?, 'owner', NULL, 'file', 'plan.pdf', 17, 'application/pdf', 'default', ?, 'uploading', 'attachment-1', ?, ?)`,
		)
		.run(CLIENT_ID, `drive/${CLIENT_ID}`, reserved, reserved);
	const waiting = await save("attachment-1", { parentId: null, id: CLIENT_ID });
	assert.equal(waiting.status, 409);
	assert.equal(waiting.body.code, "SAVE_IN_PROGRESS");
	assert.deepEqual(files(), [{ id: CLIENT_ID, status: "uploading", source: "attachment-1" }], "nothing written");

	const longAgo = Math.floor((Date.now() - TAKEOVER_MS) / 1000) - 1;
	database.db
		.prepare("UPDATE drive_items SET created_at = ?, updated_at = ? WHERE id = ?")
		.run(longAgo, longAgo, CLIENT_ID);
	const taken = await save("attachment-1", { parentId: null, id: CLIENT_ID });
	assert.equal(taken.status, 201);
	assert.equal(taken.body.item.id, CLIENT_ID);
	assert.deepEqual(files(), [{ id: CLIENT_ID, status: "ready", source: "attachment-1" }], "still one copy");
});

test("an id another file or another user holds is refused, and nothing is written", async (t) => {
	const { save, files } = await fixture(t);
	assert.equal((await save("attachment-1", { parentId: null, id: CLIENT_ID })).status, 201);
	const other = await save("attachment-2", { parentId: null, id: CLIENT_ID });
	assert.equal(other.status, 409);
	assert.equal(other.body.code, "ID_TAKEN");
	const stranger = await save("attachment-1", { parentId: null, id: CLIENT_ID }, STRANGER);
	assert.equal(stranger.status, 409);
	assert.equal(stranger.body.code, "ID_TAKEN");
	assert.equal(stranger.body.item, undefined, "the file is not shown to someone who cannot reach it");
	assert.equal(files().length, 1);
});

test("an id that is not a client id answers 400, and without one every request makes a copy as before", async (t) => {
	const { save, files } = await fixture(t);
	for (const id of ["evt_mac0123456789abcdefghijkl", "drv_short", "drv_has spaces in it 0123456789", 42, null]) {
		const answer = await save("attachment-1", { parentId: null, id });
		assert.equal(answer.status, 400, String(id));
		assert.equal(answer.body.code, "INVALID_ID");
	}
	assert.equal(files().length, 0);
	assert.equal((await save("attachment-1", { parentId: null })).status, 201);
	assert.equal((await save("attachment-1", { parentId: null })).status, 201);
	assert.equal(files().length, 2, "the web's saves are unchanged");
});

test("the claim rules", () => {
	const now = new Date(1_000_000_000);
	const row = (status, updatedAt = now, kind = "file", sourceAttachmentId = "a") => ({
		kind,
		status,
		updatedAt,
		sourceAttachmentId,
	});
	assert.equal(lib.judgeSaveClaim(null, "a", null, now).kind, "free");
	assert.equal(lib.judgeSaveClaim(row("ready"), "a", "owner", now).kind, "replay");
	assert.equal(lib.judgeSaveClaim(row("ready"), "a", "edit", now).kind, "replay");
	assert.equal(lib.judgeSaveClaim(row("ready"), "a", "view", now).kind, "taken");
	assert.equal(lib.judgeSaveClaim(row("ready"), "b", "owner", now).kind, "taken");
	assert.equal(lib.judgeSaveClaim(row("ready", now, "folder"), "a", "owner", now).kind, "taken");
	assert.equal(lib.judgeSaveClaim(row("uploading"), "a", "owner", now).kind, "in_progress");
	const old = new Date(now.getTime() - TAKEOVER_MS);
	assert.equal(lib.judgeSaveClaim(row("uploading", old), "a", "owner", now).kind, "stale");
	assert.ok(lib.isClientDriveId(CLIENT_ID));
	assert.ok(!lib.isClientDriveId(`${CLIENT_ID}${"x".repeat(20)}`));
});
