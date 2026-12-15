import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Every place that writes what a Drive list shows raises the revision of the users who see it in the same batch and
 * tells their apps (`writeDriveChange` in `src/lib/drive/revisions.ts`, B10 of the macOS plan; `bumpDriveRevisions`
 * for a change that is not a Drive write), so `GET /api/drive/items` never answers 304 to a page that changed. A trigger cannot do it (who to raise follows the folder chain and the subtree,
 * and SQLite allows no CTE in a trigger), so a new writer that does not call it fails here. A restore writes these
 * tables by name and gives the revision epoch a new value instead (`CHANGE_EPOCH_TABLES`).
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const WRITES = [
	/\.(insert|update|delete)\(\s*drive(Items|ItemColdView|Shares|Links)\s*\)/,
	/\b(INSERT\s+(OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+[`"]?drive_(items|shares|links)\b/i,
];
const TELLS = /\b(writeDriveChange|bumpDriveRevisions)\(/;

/** Writers whose writes no list shows, each with the reason. Keep it short. */
const EXEMPT = {
	// A visit to a public link records when it was opened and counts downloads; neither is in any listing.
	"src/lib/drive/public.ts": "drive_links lastAccessedAt and downloadCount only",
	// A store migration or a cold storage move changes where a file's bytes are kept, never what is listed.
	"src/lib/drive/storage-hooks.ts": "drive_items storeId and storageClass only",
};

function* sourceFiles(directory) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) yield* sourceFiles(path);
		else if (/\.(ts|tsx|mjs)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) yield path;
	}
}

function driveWriters() {
	const files = [...sourceFiles(join(root, "src")), ...sourceFiles(join(root, "server")), join(root, "worker.ts")];
	return files
		.filter((file) => {
			const source = readFileSync(file, "utf8");
			return WRITES.some((pattern) => pattern.test(source));
		})
		.map((file) => relative(root, file));
}

test("every writer of drive_items, drive_shares and drive_links raises the Drive revisions", () => {
	const writers = driveWriters();
	// The scan finds the writers it is meant to find, so a changed pattern cannot pass by finding none.
	for (const known of [
		"src/lib/drive/access.ts",
		"src/lib/drive/attachments.ts",
		"src/lib/drive/items.ts",
		"src/lib/drive/links.ts",
		"src/lib/drive/quota.ts",
		"src/lib/drive/receipts.ts",
		"src/lib/drive/shares.ts",
		"src/lib/drive/uploads.ts",
		...Object.keys(EXEMPT),
	])
		assert.ok(writers.includes(known), `${known} is no longer found as a writer`);
	const silent = writers.filter((file) => !EXEMPT[file] && !TELLS.test(readFileSync(join(root, file), "utf8")));
	assert.deepEqual(silent, [], `these write Drive rows without raising the revisions: ${silent.join(", ")}`);
});

test("the exempt writers write nothing a list shows", () => {
	const publicSource = readFileSync(join(root, "src/lib/drive/public.ts"), "utf8");
	const sets = [...publicSource.matchAll(/\.update\(driveLinks\)\s*\.set\(\{([^}]*)/g)].map((match) => match[1]);
	assert.ok(sets.length > 0);
	for (const set of sets)
		assert.match(set.replace(/\s+/g, " "), /^ lastAccessedAt: new Date\(\), (\.\.\.\(download.*)?$/);
	const hooks = readFileSync(join(root, "src/lib/drive/storage-hooks.ts"), "utf8");
	for (const match of hooks.matchAll(/\.update\(drive(?:Items|ItemColdView)\)\s*\.set\(([^)]*)\)/g))
		assert.ok(!/\b(name|parentId|trashedAt|status|size|ownerId)\b/.test(match[1]), match[1]);
	assert.ok(!/\b(insert|delete)\(drive/.test(hooks));
});

test("the scan recognises each way a Drive row is written", () => {
	const writes = (source) => WRITES.some((pattern) => pattern.test(source));
	assert.ok(writes("await db.insert(driveItems).values(row)"));
	assert.ok(writes("db\n\t.update(driveShares)\n\t.set({})"));
	assert.ok(writes("getDb(env).delete( driveLinks ).where(x)"));
	assert.ok(writes(".update(driveItemColdView)"));
	assert.ok(writes("INSERT INTO drive_items (id) VALUES (?)"));
	assert.ok(writes("insert or ignore into `drive_shares` (id)"));
	assert.ok(writes("UPDATE drive_links SET revoked_at = ?"));
	assert.ok(writes("DELETE FROM drive_items WHERE id = ?"));
	assert.ok(!writes("SELECT * FROM drive_items"));
	assert.ok(!writes("db.select().from(driveItems)"));
	assert.ok(!writes("INSERT INTO drive_revisions (user_id)"));
	assert.ok(!writes("INSERT INTO drive_upload_parts (item_id)"));
});
