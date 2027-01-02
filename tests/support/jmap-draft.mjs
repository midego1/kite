import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleModules, root } from "./modules-bundle.mjs";

/** The JMAP processor and what a test needs around it, on a migrated SQLite database with a file bucket. */
export const lib = await bundleModules(
	"kite-jmap-draft-",
	[
		["SqliteDatabase", "server/runtime/sqlite-database.ts"],
		["applyMigrations", "server/runtime/migrate.ts"],
		["FileBucket", "server/runtime/file-bucket.ts"],
		["getDb", "src/db/index.ts"],
		["processRequest", "src/lib/jmap/processor.ts"],
		["storeUpload, readBlob", "src/lib/jmap/blobs.ts"],
		["storeMessageAttachments", "src/lib/email/attachments.ts"],
		["parseRawMime", "src/lib/email/parse.ts"],
	],
	// The processor reaches many gated utility files this test never calls; tests/jmap-draft-body-utils.test.mjs
	// covers the reader of a draft's body.
	{ sourcemap: false },
);

for (const level of ["info", "warn", "error"]) console[level] = () => {};

const USING = ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"];

export async function draftFixture(t) {
	const database = new lib.SqliteDatabase(":memory:");
	const directory = mkdtempSync(join(tmpdir(), "kite-jmap-draft-"));
	t.after(() => {
		database.db.close();
		rmSync(directory, { recursive: true, force: true });
	});
	await lib.applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES
			('owner', 'owner@example.com', 'hash', 'Owner', 'admin', 1, 1),
			('other', 'other@example.com', 'hash', 'Other', 'user', 0, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, sending_enabled, created_at)
			VALUES ('domain-1', 'owner', 'example.com', 'zone-1', 'active', 'resend', 1, 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at)
			VALUES ('mbx', 'owner', 'domain-1', 'owner', 'personal', 1);
	`);
	const bucket = new lib.FileBucket(directory);
	const env = { DB: database, BUCKET: bucket, KITE_RUNTIME: "node", RESEND_API_KEY: "re_test_only" };
	const context = (userId) => ({
		env,
		db: lib.getDb(env),
		auth: {
			userId,
			email: `${userId}@example.com`,
			scopes: ["jmap"],
			mailboxIds: null,
			user: { id: userId, email: `${userId}@example.com`, role: userId === "owner" ? "admin" : "user" },
		},
		accountId: userId,
		origin: "https://kite.test",
		createdIds: {},
	});
	const ctx = context("owner");
	const upload = async (content, type, name, userId = "owner") =>
		(await lib.storeUpload(context(userId), new TextEncoder().encode(content).buffer, type, name)).blobId;
	const calls = async (methodCalls) => (await lib.processRequest(ctx, { using: USING, methodCalls })).methodResponses;
	const email = (body) => ({
		mailboxIds: { "mbx~drafts": true },
		from: [{ email: "owner@example.com" }],
		to: [{ email: "recipient@example.net" }],
		subject: "Draft",
		...body,
	});
	const create = async (body) => {
		const [[method, result]] = await calls([["Email/set", { accountId: "owner", create: { d: email(body) } }, "c"]]);
		assert.equal(method, "Email/set", JSON.stringify(result));
		return result;
	};
	const count = (table) => database.db.prepare(`SELECT count(*) AS total FROM ${table}`).get().total;
	const stored = (result) => {
		assert.deepEqual(result.notCreated, {});
		const id = result.created.d.id;
		const row = database.db.prepare("SELECT text_body AS text, html_body AS html FROM messages WHERE id = ?").get(id);
		const files = database.db
			.prepare(
				"SELECT filename, content_type, disposition, content_id FROM message_attachments WHERE message_id = ? ORDER BY filename",
			)
			.all(id)
			.map((file) => [file.filename, file.content_type, file.disposition, file.content_id]);
		return { id, text: row.text, html: row.html, files };
	};
	const objectKeys = async () => (await bucket.list()).objects.map((object) => object.key).sort();
	return { database, env, ctx, context, bucket, upload, calls, email, create, count, stored, objectKeys };
}
