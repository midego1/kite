import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bundleModules, root } from "./support/modules-bundle.mjs";

// Without statistics SQLite walks the whole mailbox for lookups that have an index of their own (on D1 every row
// read is billed). The daily job gives the planner statistics (ported from upstream Mailflare 12f7e9d).

const { SqliteDatabase, applyMigrations, refreshPlannerStatistics } = await bundleModules("kite-planner-statistics-", [
	["SqliteDatabase", "server/runtime/sqlite-database.ts"],
	["applyMigrations", "server/runtime/migrate.ts"],
	["refreshPlannerStatistics", "src/lib/maintenance/planner-statistics.ts"],
]);

const THREAD = "SELECT id FROM messages WHERE mailbox_id = 'mailbox-1' AND thread_id = 't-1' LIMIT 1";
const RAW = "SELECT id FROM messages WHERE mailbox_id = 'mailbox-1' AND raw_r2_key = 'raw/1' LIMIT 1";
// The folder list (`mailboxScopeCondition` plus the folder's status) and the counts' main query, as the list and
// counts routes build them: new statistics must not change how either is planned.
const FOLDER_PAGE =
	"SELECT id FROM messages WHERE mailbox_id = 'mailbox-1' AND (status NOT IN ('draft', 'template') OR user_id = 'user-1') AND status = 'received' AND folder_id IS NULL ORDER BY created_at DESC, id DESC LIMIT 50";
const COUNTS =
	"SELECT mailbox_id, folder_id, direction, status, \"read\", starred, snoozed_until, count(*) FROM messages WHERE mailbox_id = 'mailbox-1' AND status <> 'draft' GROUP BY mailbox_id, status, direction, folder_id, \"read\", starred, snoozed_until";

async function database(t) {
	const directory = mkdtempSync(join(tmpdir(), "kite-planner-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const db = new SqliteDatabase(join(directory, "kite.sqlite"));
	t.after(() => db.db.close());
	await applyMigrations(db, join(root, "drizzle", "migrations"));
	const statuses = ["archived", "archived", "archived", "archived", "sent", "trash", "received"];
	const rows = Array.from(
		{ length: 700 },
		(_, i) =>
			`('msg-${i}', 'user-1', 'mailbox-1', 'inbound', 'a@example.net', 'owner@example.com', '${statuses[i % statuses.length]}', 't-${Math.floor(i / 2)}', 'raw/${i}', ${1000 + i})`,
	);
	db.db.exec(`
		INSERT INTO users (id, email, password_hash, name, created_at) VALUES ('user-1', 'owner@example.com', 'hash', 'Owner', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('domain-1', 'user-1', 'example.com', 'zone-1', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mailbox-1', 'user-1', 'domain-1', 'owner', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, thread_id, raw_r2_key, created_at) VALUES ${rows.join(", ")};
	`);
	const plan = (sql) =>
		db.db
			.prepare(`EXPLAIN QUERY PLAN ${sql}`)
			.all()
			.map((row) => row.detail)
			.join(" | ");
	return { env: { DB: db, KITE_RUNTIME: "node" }, sqlite: db.db, plan };
}

test("the daily refresh gives the planner statistics, so the lookups use their own index", async (t) => {
	const { env, sqlite, plan } = await database(t);
	// Without statistics the stored-raw lookup takes the first index on mailbox_id and walks the whole mailbox.
	assert.doesNotMatch(plan(RAW), /messages_raw_r2_key_idx/);
	const before = { folderPage: plan(FOLDER_PAGE), counts: plan(COUNTS) };
	assert.match(before.folderPage, /messages_inbox_page_idx/);
	assert.match(before.counts, /COVERING INDEX messages_counts_idx/);

	assert.equal(await refreshPlannerStatistics(env), true);
	assert.ok(sqlite.prepare("SELECT count(*) AS n FROM sqlite_stat1 WHERE tbl = 'messages'").get().n > 0);
	assert.match(plan(THREAD), /messages_thread_idx \(mailbox_id=\? AND thread_id=\?\)/);
	assert.match(plan(RAW), /messages_raw_r2_key_idx \(raw_r2_key=\?\)/);
	assert.equal(plan(FOLDER_PAGE), before.folderPage);
	assert.equal(plan(COUNTS), before.counts);
});

test("on D1 it runs the plain PRAGMA optimize that D1 documents", async () => {
	const ran = [];
	const d1 = { prepare: (sql) => (ran.push(sql), { run: async () => ({}) }) };
	assert.equal(await refreshPlannerStatistics({ DB: d1 }), true);
	assert.deepEqual(ran, ["PRAGMA optimize"]);
});

test("a database that refuses the pragma is not a failed job", async () => {
	const refusing = {
		prepare: () => ({
			run: async () => {
				throw new Error("not authorized");
			},
		}),
	};
	assert.equal(await refreshPlannerStatistics({ DB: refusing }), false);
});

test("both runtimes run it from the daily cron, after pruning", () => {
	for (const file of ["worker.ts", "server/runtime/scheduler.ts"]) {
		const source = readFileSync(join(root, file), "utf8");
		assert.match(source, /runDatabasePruning\(env, now\)\)[\s\S]{0,200}refreshPlannerStatistics\(env\)/, file);
	}
});
