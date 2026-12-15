import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Every place that writes `calendar_events` tells the user's tabs and apps (`module_changed`, B9 of the macOS plan):
 * it calls `emitCalendarWrites`, which also sends the webhooks, or `notifyCalendarChanged` (`src/lib/calendar/
 * webhook-events.ts`). The change log itself needs nothing: triggers fill it. A new writer that calls neither fails
 * here, so an app never waits for its next poll to see the change.
 */
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const WRITES = [
	/\.(insert|update|delete)\(\s*calendarEvents\s*\)/,
	/\b(INSERT\s+(OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+[`"]?calendar_events\b/i,
];
const TELLS = /\b(emitCalendarWrites|notifyCalendarChanged)\(/;

function* sourceFiles(directory) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) yield* sourceFiles(path);
		else if (/\.(ts|tsx|mjs)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) yield path;
	}
}

function calendarWriters() {
	const files = [...sourceFiles(join(root, "src")), ...sourceFiles(join(root, "server")), join(root, "worker.ts")];
	return files
		.filter((file) => {
			const source = readFileSync(file, "utf8");
			return WRITES.some((pattern) => pattern.test(source));
		})
		.map((file) => relative(root, file));
}

test("every writer of calendar_events sends module_changed through emitCalendarWrites or notifyCalendarChanged", () => {
	const writers = calendarWriters();
	// The scan finds the writers it is meant to find, so a changed pattern cannot pass by finding none.
	for (const known of [
		"src/lib/calendar/event-writes.ts",
		"src/app/api/calendar/events/[eventId]/route.ts",
		"src/lib/booking/create.ts",
		"src/lib/calendar/time-zone.ts",
		"src/lib/calendar/reminders.ts",
		"src/lib/calendar/tools.ts",
		"src/lib/agent/auto-read/calendar-effects.ts",
		"src/lib/agent/auto-read/calendar-undo.ts",
	])
		assert.ok(writers.includes(known), `${known} is no longer found as a writer`);
	const silent = writers.filter((file) => !TELLS.test(readFileSync(join(root, file), "utf8")));
	assert.deepEqual(silent, [], `these write calendar_events without telling: ${silent.join(", ")}`);
});

test("the scan recognises each way a calendar event is written", () => {
	const writes = (source) => WRITES.some((pattern) => pattern.test(source));
	assert.ok(writes("await db.insert(calendarEvents).values(row)"));
	assert.ok(writes("db\n\t.update(calendarEvents)\n\t.set({})"));
	assert.ok(writes("getDb(env).delete( calendarEvents ).where(x)"));
	assert.ok(writes("INSERT INTO calendar_events (id) VALUES (?)"));
	assert.ok(writes("insert or ignore into `calendar_events` (id)"));
	assert.ok(writes("UPDATE calendar_events SET title = ?"));
	assert.ok(writes("DELETE FROM calendar_events WHERE id = ?"));
	assert.ok(!writes("SELECT * FROM calendar_events"));
	assert.ok(!writes("db.select().from(calendarEvents)"));
	assert.ok(!writes("INSERT INTO calendar_changes (seq)"));
});
