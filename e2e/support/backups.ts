import { sql } from "./drive";

/** A finished full backup of invented numbers, written straight into the database: a real one cannot meet an outage here. */
export type FullBackupRow = {
	id: string;
	/** Made at 02:00 UTC that many days ago; "newest" is a minute from now, after any backup another test made. */
	daysAgo: number | "newest";
	trigger?: "manual" | "scheduled";
	size?: number;
	objects: { count: number; bytes: number; missing?: number; failed?: number; unreachable?: number };
	/** How many of the newest mails stand for the files that are not in it, by name. */
	named?: number;
	/** Files that were not checked, changed since, or found again after the list was damaged. */
	checks?: { unchecked?: number; changed?: number; recovered?: number; kept?: number; searchUnfinished?: true };
	/** Made before Kite told a file that is gone from one it could not reach. */
	old?: boolean;
	/** Still waiting to try the failed files again. */
	waiting?: boolean;
	/** JSON of `backups.objects_restore`. */
	restore?: Record<string, unknown>;
};

const quoted = (value: string) => `'${value.replaceAll("'", "''")}'`;

function insertStatement(row: FullBackupRow): string {
	const { count, bytes, missing = 0, failed = 0, unreachable = 0 } = row.objects;
	const at = row.daysAgo === "newest" ? "unixepoch() + 60" : `(unixepoch() / 86400 - ${row.daysAgo}) * 86400 + 7200`;
	const day = `strftime('%Y-%m-%d', ${at}, 'unixepoch')`;
	const run = { run: "copy", step: 9, source: "bodies", after: null, part: 1, count, size: bytes, missing, failed };
	const mark = { ...(row.old ? {} : { exactAt: run.step, unreachable }), ...row.checks };
	const again = row.waiting
		? { again: { tries: 1, part: 1, count: 0, size: 0, missing: 0, failed: 0, sample: [] } }
		: {};
	const why = `CASE WHEN row_number() OVER (ORDER BY max(created_at) DESC) > ${row.named ?? 0} THEN 'gone' ELSE '${unreachable ? "unreachable" : "failed"}' END`;
	const sample = `(SELECT json_group_array(json_object('key', key, 'why', why)) FROM (SELECT raw_r2_key AS key, ${why} AS why FROM messages WHERE raw_r2_key IS NOT NULL AND subject <> '' GROUP BY subject ORDER BY max(created_at) DESC LIMIT ${(row.named ?? 0) + (row.named ? Math.min(missing, 2) : 0)}))`;
	const cursor = `json_set(${quoted(JSON.stringify({ ...run, ...mark, ...again }))}, '$.sample', json(${sample}))`;
	return `INSERT INTO backups (id, status, trigger, filename, r2_key, size, created_at, started_at, completed_at, objects_status, objects_prefix, objects_count, objects_size, objects_missing, objects_failed, objects_cursor, objects_restore, objects_updated_at) VALUES (${quoted(row.id)}, 'completed', '${row.trigger ?? "scheduled"}', 'kite-' || ${day} || '.json', 'backups/database/${row.id}.json', ${row.size ?? 4_300_000}, ${at}, ${at}, ${at} + 9, '${row.waiting ? "copying" : "completed"}', 'backups/objects/' || ${day} || '-${row.id}', ${count}, ${bytes}, ${missing}, ${failed}, ${cursor}, ${row.restore ? quoted(JSON.stringify(row.restore)) : "NULL"}, unixepoch())`;
}

export function insertFullBackups(rows: FullBackupRow[]): void {
	sql(rows.map(insertStatement).join("; "));
}

export function removeBackupRows(ids: string[]): void {
	sql(`DELETE FROM backups WHERE id IN (${ids.map(quoted).join(", ")})`);
}
