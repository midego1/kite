import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { at, createConversationFixture } from "./conversation-page-utils.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-conversation-page-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		page: join(root, "src/app/api/messages/utils.ts"),
		database: join(root, "server/runtime/sqlite-database.ts"),
	},
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	sourcemap: "inline",
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	external: ["better-sqlite3", "drizzle-orm", "drizzle-orm/*"],
	logLevel: "silent",
});

const { loadConversationPage } = await import(pathToFileURL(join(outDir, "page.mjs")).href);
const { SqliteDatabase } = await import(pathToFileURL(join(outDir, "database.mjs")).href);

test("deep conversation pages use two queries and report the real total", async (t) => {
	const rows = Array.from({ length: 15000 }, (_, index) => at(index, `m${String(index).padStart(5, "0")}`));
	const fixture = createConversationFixture(SqliteDatabase, rows);
	t.after(() => fixture.database.db.close());
	const page = await loadConversationPage({ db: fixture.db, where: fixture.where, offset: 12500, limit: 25 });

	assert.equal(fixture.queryCount(), 2);
	assert.equal(page.total, 15000);
	assert.equal(page.ids.length, 25);
	assert.equal(page.ids[0], "m02499");
	assert.equal(page.ids.at(-1), "m02475");
});

test("a long conversation does not consume one query per batch of messages", async (t) => {
	const rows = Array.from({ length: 15000 }, (_, index) =>
		at(index, `m${String(index).padStart(5, "0")}`, "long-thread"),
	);
	const fixture = createConversationFixture(SqliteDatabase, rows);
	t.after(() => fixture.database.db.close());
	const page = await loadConversationPage({ db: fixture.db, where: fixture.where, offset: 0, limit: 25 });

	assert.equal(fixture.queryCount(), 2);
	assert.equal(page.total, 1);
	assert.deepEqual(page.ids, ["m14999"]);
});

test("equal timestamps select one head per thread before applying the offset", async (t) => {
	const fixture = createConversationFixture(SqliteDatabase, [
		at(100, "a", "same-thread"),
		at(100, "c", "same-thread"),
		at(100, "b", null),
	]);
	t.after(() => fixture.database.db.close());
	const first = await loadConversationPage({ db: fixture.db, where: fixture.where, offset: 0, limit: 1 });
	const second = await loadConversationPage({ db: fixture.db, where: fixture.where, offset: 1, limit: 1 });

	assert.deepEqual(first, { ids: ["c"], total: 2 });
	assert.deepEqual(second, { ids: ["b"], total: 2 });
});

test("messages of one thread stored in the same second: the one stored last is the head, whatever its id", async (t) => {
	for (const order of [
		["a", "c", "b"],
		["c", "b", "a"],
		["b", "a", "c"],
	]) {
		const fixture = createConversationFixture(
			SqliteDatabase,
			order.map((id) => at(100, id, "same-thread")),
		);
		t.after(() => fixture.database.db.close());
		const page = await loadConversationPage({ db: fixture.db, where: fixture.where, offset: 0, limit: 5 });
		assert.deepEqual(page, { ids: [order.at(-1)], total: 1 }, order.join());
	}
});

test("counts and conversation heads share mailbox and status filters", async (t) => {
	const fixture = createConversationFixture(SqliteDatabase, [
		at(100, "visible", "shared-thread"),
		at(200, "other-mailbox", "shared-thread", "theirs"),
		at(300, "archived", "shared-thread", "mine", "archived"),
		at(400, "hidden-thread", "hidden", "theirs"),
	]);
	t.after(() => fixture.database.db.close());
	const page = await loadConversationPage({ db: fixture.db, where: fixture.where, offset: 0, limit: 25 });

	assert.deepEqual(page, { ids: ["visible"], total: 1 });
});

test("an offset past the end returns no heads and retains the real total", async (t) => {
	const fixture = createConversationFixture(SqliteDatabase, [at(1, "only-message")]);
	t.after(() => fixture.database.db.close());
	const page = await loadConversationPage({ db: fixture.db, where: fixture.where, offset: 50, limit: 25 });

	assert.equal(fixture.queryCount(), 2);
	assert.deepEqual(page, { ids: [], total: 1 });
});

test("with columns the page's rows come in the same two queries, in the page's order", async (t) => {
	// The fixture's own table, under the name the page query joins on.
	const { sqliteTable, text, integer } = await import("drizzle-orm/sqlite-core");
	const table = sqliteTable("messages", {
		id: text("id").primaryKey(),
		threadId: text("thread_id"),
		createdAt: integer("created_at").notNull(),
	});
	const columns = { id: table.id, threadId: table.threadId, createdAt: table.createdAt };
	const fixture = createConversationFixture(SqliteDatabase, [
		at(100, "a", "same-thread"),
		at(100, "c", "same-thread"),
		at(100, "b", null),
		at(300, "d", "busy"),
		at(200, "e", "busy"),
		at(250, "f", null),
		at(50, "g", "old"),
		at(400, "other", "busy", "theirs"),
	]);
	t.after(() => fixture.database.db.close());
	for (const input of [
		{ offset: 0, limit: 25 },
		{ offset: 1, limit: 2 },
		{ offset: 9, limit: 2 },
		{ offset: 0, limit: 2, cursor: { createdAt: new Date(250_000), id: "f" } },
		{ offset: 0, limit: 25, cursor: { createdAt: new Date(100_000), id: "c" } },
	]) {
		const before = fixture.queryCount();
		const ids = await loadConversationPage({ db: fixture.db, where: fixture.where, ...input });
		const withRows = await loadConversationPage({ db: fixture.db, where: fixture.where, ...input, columns });
		assert.equal(fixture.queryCount() - before, 4, JSON.stringify(input));
		assert.deepEqual(withRows.ids, ids.ids, JSON.stringify(input));
		assert.equal(withRows.total, ids.total);
		assert.deepEqual(
			withRows.rows.map((row) => row.id),
			ids.ids,
		);
	}
	const all = await loadConversationPage({ db: fixture.db, where: fixture.where, offset: 0, limit: 25, columns });
	assert.deepEqual(all.rows, [
		{ id: "d", threadId: "busy", createdAt: 300 },
		{ id: "f", threadId: null, createdAt: 250 },
		{ id: "c", threadId: "same-thread", createdAt: 100 },
		{ id: "b", threadId: null, createdAt: 100 },
		{ id: "g", threadId: "old", createdAt: 50 },
	]);
	assert.equal(all.total, 5);
});
