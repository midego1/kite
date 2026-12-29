import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { getPlatformProxy } from "wrangler";
import { lib } from "./backup-outage.mjs";
import { root } from "./modules-bundle.mjs";

/**
 * The two databases Kite runs on: the class of the Node server, and D1 as wrangler runs it locally (its own process,
 * in memory, no account).
 */
const migrations = join(root, "drizzle/migrations");
const scratch = mkdtempSync(join(tmpdir(), "kite-backup-databases-"));
let platform;
after(async () => {
	await platform?.dispose();
	rmSync(scratch, { recursive: true, force: true });
});

/** One database for all tests of a file: a test empties the tables it uses first. */
export async function openD1() {
	if (!platform) {
		const configPath = join(scratch, "wrangler.json");
		const d1 = { binding: "DB", database_name: "test", database_id: "test" };
		writeFileSync(configPath, JSON.stringify({ name: "test", compatibility_date: "2026-01-01", d1_databases: [d1] }));
		platform = await getPlatformProxy({ configPath, persist: false, envFiles: [], remoteBindings: false });
		const files = readdirSync(migrations).filter((name) => name.endsWith(".sql"));
		for (const name of files.sort()) {
			const statements = readFileSync(join(migrations, name), "utf8").split("--> statement-breakpoint");
			const { DB } = platform.env;
			await DB.batch(statements.filter((sql) => sql.trim()).map((sql) => DB.prepare(sql)));
		}
	}
	return platform.env.DB;
}

export async function openSqlite(t) {
	const db = new lib.SqliteDatabase(":memory:");
	t.after(() => db.db.close());
	await lib.applyMigrations(db, migrations);
	return db;
}
