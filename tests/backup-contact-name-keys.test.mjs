import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test, { after } from "node:test";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { copyMigrationsBefore, migrationsDir, seedAccountData } from "./support/module-database.mjs";
import { bundleModules } from "./support/modules-bundle.mjs";

const { SqliteDatabase, applyMigrations, exportDatabaseRecords, restoreDatabaseRecords } = await bundleModules(
	"kite-backup-contact-name-keys-",
	[
		["SqliteDatabase", "server/runtime/sqlite-database.ts"],
		["applyMigrations", "server/runtime/migrate.ts"],
		["exportDatabaseRecords, restoreDatabaseRecords", "src/lib/backups/export.ts"],
	],
);

const scratch = makeBundleDirectory("kite-backup-contact-name-keys-dirs-");
after(() => rmSync(scratch, { recursive: true, force: true }));
const preDirectory = copyMigrationsBefore(scratch, 122);

async function database(t, dir = migrationsDir) {
	const db = new SqliteDatabase(":memory:");
	t.after(() => db.db.close());
	await applyMigrations(db, dir);
	return db;
}

const encode = (document) => new TextEncoder().encode(JSON.stringify(document)).buffer;
const exportDocument = async (db) => JSON.parse(new TextDecoder().decode(await exportDatabaseRecords(db)));
const contactsOf = (db, columns) => db.db.prepare(`SELECT ${columns} FROM contacts ORDER BY id`).all();

/** A source with keyed contacts: one key as this release works it out, one another release (or a hand) left wrong. */
async function keyedSource(t) {
	const source = await database(t);
	seedAccountData(source);
	source.db.exec(`
		INSERT INTO contacts (id, user_id, email, display_name, source, created_at, name_key) VALUES
			('c-1', 'owner', 'ali@contacts.test', 'محمد علي', 'manual', 1, 'محمد علي'),
			('c-2', 'owner', 'wang@contacts.test', '王小明', 'outbound', 1, 'not what it normalises to'),
			('c-3', 'owner', 'plain@contacts.test', 'Plain Name', 'manual', 1, NULL);
	`);
	const document = await exportDocument(source);
	assert.ok(
		document.tables.contacts.some((row) => row.name_key === "not what it normalises to"),
		"the export carries the column as stored",
	);
	return document;
}

test("a restore clears every stored contact name key, so the release that reads them works them out again", async (t) => {
	const document = await keyedSource(t);
	const target = await database(t);
	await restoreDatabaseRecords(target, encode(document));
	assert.deepEqual(contactsOf(target, "id, display_name AS name, name_key AS key"), [
		{ id: "c-1", name: "محمد علي", key: null },
		{ id: "c-2", name: "王小明", key: null },
		{ id: "c-3", name: "Plain Name", key: null },
	]);
});

test("a backup with name keys restores into a database from before 0122, which has no such column", async (t) => {
	const document = await keyedSource(t);
	const target = await database(t, preDirectory);
	await restoreDatabaseRecords(target, encode(document));
	assert.deepEqual(contactsOf(target, "id, display_name AS name"), [
		{ id: "c-1", name: "محمد علي" },
		{ id: "c-2", name: "王小明" },
		{ id: "c-3", name: "Plain Name" },
	]);
});
