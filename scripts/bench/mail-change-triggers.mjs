#!/usr/bin/env node
/**
 * What the mail change log's triggers (migration 0120) cost on the hot write paths: delivery (a message and its
 * attachments), marking read, moving and deleting, on a file database migrated like production, once with the
 * triggers and once without them. Not part of CI; run it by hand: `node scripts/bench/mail-change-triggers.mjs`.
 * Options: `--messages <n>` (default 20000), `--batch <n>` statements per transaction (default 50, like a D1 batch).
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { values } = parseArgs({
	options: { messages: { type: "string", default: "20000" }, batch: { type: "string", default: "50" } },
});
/** A positive whole number, or the run stops before anything is created. */
function positive(name) {
	const value = Number(values[name]);
	if (!Number.isSafeInteger(value) || value < 1) {
		console.error(`--${name} must be a positive whole number, not ${JSON.stringify(values[name])}`);
		process.exit(2);
	}
	return value;
}
const MESSAGES = positive("messages");
const BATCH = positive("batch");

// Below the repository, so the bundle resolves better-sqlite3 from node_modules.
mkdirSync(join(root, "test-results"), { recursive: true });
const directory = mkdtempSync(join(root, "test-results", "mail-change-bench-"));
process.on("exit", () => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: [
			`export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";`,
			`export { applyMigrations } from "./server/runtime/migrate.ts";`,
		].join("\n"),
		resolveDir: root,
		sourcefile: "bench-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	absWorkingDir: root,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
});
const { SqliteDatabase, applyMigrations } = await import(pathToFileURL(join(directory, "entry.mjs")).href);

async function prepareDatabase(name, withTriggers) {
	const database = new SqliteDatabase(join(directory, `${name}.db`));
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const { db } = database;
	if (!withTriggers)
		for (const { name: trigger } of db
			.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'mail_changes_%'")
			.all())
			db.exec(`DROP TRIGGER ${trigger}`);
	db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('owner', 'owner@example.com', 'x', 'Owner', 'admin', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('domain-1', 'owner', 'example.com', 'zone', 'active', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES
			('mbx-1', 'owner', 'domain-1', 'one', 'personal', 1), ('mbx-2', 'owner', 'domain-1', 'two', 'personal', 1);
	`);
	return db;
}

/** Runs `statement(index)` for every index, `BATCH` to a transaction, and answers microseconds per statement. */
function timed(db, count, statement) {
	const started = process.hrtime.bigint();
	for (let start = 0; start < count; start += BATCH)
		db.transaction(() => {
			for (let index = start; index < Math.min(count, start + BATCH); index++) statement(index);
		})();
	return Number(process.hrtime.bigint() - started) / 1000 / count;
}

function run(db) {
	const body = "Hello there. ".repeat(200);
	const insertMessage = db.prepare(
		`INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, snippet, text_body, status, thread_id, created_at)
		VALUES (?, 'owner', 'mbx-1', 'inbound', 'a@b.test', 'one@example.com', ?, ?, ?, 'received', ?, ?)`,
	);
	const insertAttachment = db.prepare(
		`INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, created_at)
		VALUES (?, ?, 'a.pdf', 'application/pdf', 1000, ?, 1)`,
	);
	const markRead = db.prepare("UPDATE messages SET read = 1 WHERE id = ?");
	const spam = db.prepare("UPDATE messages SET spam_signals = '[]', spam_score = 1 WHERE id = ?");
	const move = db.prepare("UPDATE messages SET status = 'archived' WHERE id = ?");
	const remove = db.prepare("DELETE FROM messages WHERE id = ?");
	const id = (index) => `msg-${index}`;
	return {
		"deliver (message + attachment on every 4th)": timed(db, MESSAGES, (index) => {
			insertMessage.run(id(index), `Subject ${index}`, body.slice(0, 200), body, `thr-${index % 500}`, index);
			if (index % 4 === 0) insertAttachment.run(`att-${index}`, id(index), `attachments/${index}`);
		}),
		"mark read": timed(db, MESSAGES, (index) => markRead.run(id(index))),
		"open read mail (not logged)": timed(db, MESSAGES, (index) => markRead.run(id(index))),
		"spam analysis (not logged)": timed(db, MESSAGES, (index) => spam.run(id(index))),
		archive: timed(db, MESSAGES, (index) => move.run(id(index))),
		delete: timed(db, MESSAGES, (index) => remove.run(id(index))),
	};
}

const without = run(await prepareDatabase("without", false));
const withLog = await prepareDatabase("with", true);
const withTriggers = run(withLog);
const logRows = withLog.prepare("SELECT count(*) AS n FROM mail_changes").get().n;

console.log(`${MESSAGES} messages, ${BATCH} statements a transaction, file database (better-sqlite3)\n`);
console.log("operation".padEnd(44), "without µs".padStart(11), "with µs".padStart(9), "extra µs".padStart(9));
for (const [name, before] of Object.entries(without)) {
	const after = withTriggers[name];
	console.log(
		name.padEnd(44),
		before.toFixed(1).padStart(11),
		after.toFixed(1).padStart(9),
		(after - before).toFixed(1).padStart(9),
	);
}
console.log(`\nlog rows written: ${logRows} (${(logRows / MESSAGES).toFixed(2)} per message over its life)`);
