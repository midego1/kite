import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test, { after } from "node:test";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { copyMigrationsBefore, migrationsDir } from "./support/module-database.mjs";
import { bundleModules } from "./support/modules-bundle.mjs";

// Admin → General: "Default inbox design for new accounts" (docs/kite-inbox/PLAN.md section 4, item 4).

const {
	SqliteDatabase,
	applyMigrations,
	createDb,
	applyDefaultInboxDesign,
	readDefaultInboxDesign,
	saveDefaultInboxDesign,
	readLayoutPreferences,
	saveLayoutPreferences,
} = await bundleModules("kite-default-inbox-design-", [
	["SqliteDatabase", "server/runtime/sqlite-database.ts"],
	["applyMigrations", "server/runtime/migrate.ts"],
	["createDb", "src/db/index.ts"],
	[
		"applyDefaultInboxDesign, readDefaultInboxDesign, saveDefaultInboxDesign",
		"src/lib/preferences/default-inbox-design.ts",
	],
	["readLayoutPreferences, saveLayoutPreferences", "src/lib/preferences/layout.ts"],
]);

const scratch = makeBundleDirectory("kite-default-inbox-design-dirs-");
after(() => rmSync(scratch, { recursive: true, force: true }));
const preDirectory = copyMigrationsBefore(scratch, 117);

async function database(t, dir = migrationsDir) {
	const sqlite = new SqliteDatabase(":memory:");
	t.after(() => sqlite.db.close());
	await applyMigrations(sqlite, dir);
	return { sqlite, db: createDb(sqlite) };
}

function addUser(sqlite, id) {
	sqlite.db
		.prepare("INSERT INTO users (id, email, password_hash, name, created_at) VALUES (?, ?, 'hash', ?, 1)")
		.run(id, `${id}@example.com`, id);
}

const layoutOf = async (db, userId) => (await readLayoutPreferences(db, userId)).layout;

test("classic is the default until an admin chooses, and nothing is written for it", async (t) => {
	const { sqlite, db } = await database(t);
	assert.deepEqual(await readDefaultInboxDesign(db), { design: "classic", migrationPending: false });
	addUser(sqlite, "unset");
	await applyDefaultInboxDesign(db, "unset");
	assert.equal(await layoutOf(db, "unset"), null);

	await saveDefaultInboxDesign(db, "classic");
	addUser(sqlite, "classic");
	await applyDefaultInboxDesign(db, "classic");
	assert.equal(await layoutOf(db, "classic"), null);
});

test("glass applies only to accounts created after it is set, and never over a choice of their own", async (t) => {
	const { sqlite, db } = await database(t);
	addUser(sqlite, "before");
	addUser(sqlite, "chose-classic");
	await saveLayoutPreferences(db, "chose-classic", { inboxDesign: "classic", density: "compact" });

	await saveDefaultInboxDesign(db, "glass");
	assert.deepEqual(await readDefaultInboxDesign(db), { design: "glass", migrationPending: false });
	addUser(sqlite, "after");
	await applyDefaultInboxDesign(db, "after");
	await applyDefaultInboxDesign(db, "chose-classic");

	assert.deepEqual(await layoutOf(db, "after"), { inboxDesign: "glass" });
	assert.equal(await layoutOf(db, "before"), null, "an existing account is untouched");
	assert.deepEqual(await layoutOf(db, "chose-classic"), { inboxDesign: "classic", density: "compact" });

	// The new account can leave it like any other choice, and turning the default back changes nobody.
	await saveLayoutPreferences(db, "after", { inboxDesign: "classic" });
	await saveDefaultInboxDesign(db, "classic");
	addUser(sqlite, "later");
	await applyDefaultInboxDesign(db, "later");
	assert.deepEqual(await layoutOf(db, "after"), { inboxDesign: "classic" });
	assert.equal(await layoutOf(db, "later"), null);
});

test("a change and its audit row are saved together or not at all", async (t) => {
	const { sqlite, db } = await database(t);
	addUser(sqlite, "owner");
	const audited = () =>
		sqlite.db
			.prepare("SELECT actor_user_id, metadata FROM audit_logs WHERE action = 'inbox.default_design_changed'")
			.all()
			.map((row) => ({ ...row }));

	await saveDefaultInboxDesign(db, "glass", "owner");
	assert.deepEqual(audited(), [{ actor_user_id: "owner", metadata: '{"design":"glass"}' }]);
	// Saving what is already there names no one, so nothing is added.
	await saveDefaultInboxDesign(db, "glass");
	assert.equal(audited().length, 1);

	sqlite.db.exec("DROP TABLE audit_logs");
	await assert.rejects(saveDefaultInboxDesign(db, "classic", "owner"));
	assert.equal((await readDefaultInboxDesign(db)).design, "glass", "the setting rolled back with its audit row");
});

test("before migration 0117 the default reads as classic and creating an account is not disturbed", async (t) => {
	const { sqlite, db } = await database(t, preDirectory);
	assert.deepEqual(await readDefaultInboxDesign(db), { design: "classic", migrationPending: true });
	addUser(sqlite, "early");
	await applyDefaultInboxDesign(db, "early");
	assert.equal(await layoutOf(db, "early"), null);
});

test("a failure to write the layout is logged, never thrown at account creation", async (t) => {
	const { sqlite, db } = await database(t);
	await saveDefaultInboxDesign(db, "glass");
	const warn = t.mock.method(console, "warn", () => {});
	// No such user: the foreign key refuses the row.
	await applyDefaultInboxDesign(db, "nobody");
	sqlite.db.exec("DROP TABLE user_preferences");
	addUser(sqlite, "later");
	await applyDefaultInboxDesign(db, "later");
	assert.equal(warn.mock.callCount(), 2);
});
