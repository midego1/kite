import { clearModuleStateCache } from "@/lib/modules/state";
import { clearStorageConfigCache } from "@/lib/storage/config";
import { clearSummaryAvailabilityCache } from "@/lib/agent/summaries/availability";
import type { DatabaseRecord } from "./types";
import { fillBookingEventSlug, isDatabaseRecord } from "./utils";
import { detachMissingExternalAccount, detachMissingReportMessage, restoredBackupRow } from "./external-accounts-utils";
import { BackupDocumentScanner, INVALID_BACKUP_MESSAGE, parseJsonBytes, readSourcePages } from "./backup-reader-utils";
import {
	legacyBodyStatement,
	CHANGE_EPOCH_TABLES,
	planEpochBumps,
	planRestoreDeletes,
	probeStatement,
	rowDigest,
	restoreSegments,
	TableInsertBuilder,
} from "./restore-utils";
import { RestoreBatchWriter } from "./restore-writer";
import type {
	BackupSource,
	BackupTableRange,
	PreparedRestore,
	PreparedRestoreTable,
	RestoreCursor,
	RestorePosition,
	RestoreRunOptions,
	RestoreSegment,
	RestoreStatement,
} from "./restore-types";

export const RESTORE_START: RestorePosition = { segment: 0, offset: null, rows: 0 };

/**
 * A backup row as it is inserted: older rows get the fields later releases added, credentials are dropped, a
 * message whose connected account the backup does not restore loses that link (`externalAccountIds`), and a bounced
 * address whose report message the restore did not write loses that one (`reportMessageIds`).
 */
export function restoredRow(
	table: string,
	row: DatabaseRecord,
	externalAccountIds: ReadonlySet<string> | null = null,
	reportMessageIds: ReadonlySet<string> | null = null,
): DatabaseRecord {
	if (table === "booking_events") fillBookingEventSlug(row);
	const restored = detachMissingExternalAccount(table, restoredBackupRow(table, row), externalAccountIds);
	return detachMissingReportMessage(table, restored, reportMessageIds);
}

type RangeRow = { value: unknown; end: number };

/**
 * Reads one table's rows back by its range, a page at a time, from its start or (with `after`) right after the
 * row that ends at that byte.
 */
async function* readRange(
	source: BackupSource,
	range: BackupTableRange,
	after: number | null,
): AsyncGenerator<RangeRow> {
	const start = after ?? range.start;
	const scanner = new BackupDocumentScanner("rows", { baseOffset: start, resumeAfterRow: after !== null });
	for await (const page of readSourcePages(source, start, range.end)) {
		for (const event of scanner.push(page)) {
			if (event.type === "row") yield { value: parseJsonBytes(event.raw), end: event.end };
		}
	}
	scanner.finish();
}

/** Stops the restore at a batch boundary once the deadline passed; returns where to continue. */
class Deadline extends Error {}

type SegmentContext = {
	writer: RestoreBatchWriter;
	source: BackupSource;
	index: number;
	from: RestorePosition;
	/** The furthest position whose statements have all been handed to the writer. */
	reached: RestorePosition;
	checkDeadline: () => void;
	/** The connected accounts the backup restores, or null when the plan predates recording them. */
	externalAccountIds: ReadonlySet<string> | null;
	/**
	 * The report messages the bounced addresses name (null when the plan predates recording them), and those this
	 * run wrote in the messages segment, which a single-batch restore has not committed yet.
	 */
	reportMessages: { named: ReadonlySet<string>; written: Set<string> } | null;
	db: D1Database;
};

/**
 * The named report messages the restore wrote: the ones this run passed in the messages segment, and any an earlier
 * run of a continued restore committed (after the deletes, every message in the database is a restored one).
 */
async function restoredReportMessages(context: SegmentContext): Promise<ReadonlySet<string> | null> {
	const reports = context.reportMessages;
	if (!reports) return null;
	const restored = new Set(reports.written);
	const unseen = [...reports.named].filter((id) => !restored.has(id));
	if (unseen.length) {
		const { results } = await context.db
			.prepare("SELECT id FROM messages WHERE id IN (SELECT value FROM json_each(?))")
			.bind(JSON.stringify(unseen))
			.all<{ id: string }>();
		for (const row of results) restored.add(row.id);
	}
	return restored;
}

async function writeRows(table: PreparedRestoreTable, context: SegmentContext): Promise<void> {
	const { writer, index, from } = context;
	if (!table.range?.rows) return;
	const reportMessageIds = table.name === "email_suppressions" ? await restoredReportMessages(context) : null;
	const reports = table.name === "messages" ? context.reportMessages : null;
	const columns = new Set(table.columns);
	const builder = new TableInsertBuilder<RestorePosition>(table.name, columns, { ignoreConflicts: table.merge });
	const emit = async (built: ReturnType<typeof builder.finish>) => {
		if (!built) return;
		// A merge table's insert is `OR IGNORE` (idempotent: a row the batch already committed before an
		// interruption is simply ignored the second time), so resuming needs no probe to tell whether it ran —
		// it is always safe to run again, unlike a plain insert that would collide on an already-committed row.
		await writer.add(
			built.statement,
			built.meta,
			table.merge ? null : { table: table.name, row: built.last, primaryKey: table.primaryKey, columns },
		);
		context.reached = built.meta!;
		context.checkDeadline();
	};
	let rows = from.segment === index ? from.rows : 0;
	for await (const row of readRange(context.source, table.range, from.segment === index ? from.offset : null)) {
		if (!isDatabaseRecord(row.value)) throw new Error(INVALID_BACKUP_MESSAGE);
		rows++;
		if (reports?.named.has(String(row.value.id))) reports.written.add(String(row.value.id));
		await emit(
			builder.add(restoredRow(table.name, row.value, context.externalAccountIds, reportMessageIds), {
				segment: index,
				offset: row.end,
				rows,
			}),
		);
	}
	if (rows !== table.range.rows) throw new Error("The backup file changed or could not be read while restoring");
	const last = builder.finish();
	if (last) last.meta = { segment: index + 1, offset: null, rows: 0 };
	await emit(last);
}

/** The legacy bodies, as updates that may run twice, so they need no probe. */
async function writeBodies(segment: Extract<RestoreSegment, { kind: "bodies" }>, context: SegmentContext) {
	const { writer, index, from } = context;
	const columns = new Set(segment.columns);
	let rows = from.segment === index ? from.rows : 0;
	for await (const row of readRange(context.source, segment.range, from.segment === index ? from.offset : null)) {
		rows++;
		const statement = legacyBodyStatement(row.value, columns);
		if (!statement) continue;
		context.reached = { segment: index, offset: row.end, rows };
		await writer.add(statement, context.reached);
		context.checkDeadline();
	}
}

/** The change epoch tables this database has, given a new epoch with the deletes (`planEpochBumps`). */
async function epochBumps(db: D1Database): Promise<RestoreStatement[]> {
	const { results } = await db
		.prepare(
			`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${CHANGE_EPOCH_TABLES.map(() => "?").join(", ")})`,
		)
		.bind(...CHANGE_EPOCH_TABLES)
		.all<{ name: string }>();
	return planEpochBumps(results.map((row) => row.name));
}

/**
 * Gives the change epochs a new value again once every row is in. A restore that runs call after call commits its
 * segments one by one, so a state or a Drive ETag taken between them (after the deletes, before the rows) would
 * otherwise stay valid for a database that went on changing under it. Runs outside the writer: it changes no row the
 * resume probes look at, and running it twice is harmless.
 */
async function renewEpochs(db: D1Database): Promise<void> {
	const bumps = await epochBumps(db);
	if (bumps.length) await db.batch(bumps.map((statement) => db.prepare(statement.sql).bind(...statement.params)));
}

/**
 * Statements that may run twice (the DELETEs, the kept upserts): only the last one moves the restore past the
 * segment, so a resume after a batch in the middle runs the whole segment again rather than skipping its rest.
 */
async function writeRepeatable(writer: RestoreBatchWriter, statements: RestoreStatement[], context: SegmentContext) {
	const start = { segment: context.index, offset: null, rows: 0 };
	const next = { segment: context.index + 1, offset: null, rows: 0 };
	for (const [index, statement] of statements.entries())
		await writer.add(statement, index === statements.length - 1 ? next : start);
}

/**
 * Pass two: empties the restored tables (children first) and inserts each table's rows (parents first) as they
 * are read, through `writer`, with the kept backup rows right after the `backups` table. A restore that fits in one
 * D1 batch is one transaction; a larger one commits batch by batch, so the caller must hold a snapshot to roll
 * back to when this throws after `writer.committedBatches` became non-zero.
 *
 * Starts at `from` and returns null when the restore is complete, or, once `deadline` passed, the position to
 * continue from after the last committed batch. Each call gets at least one statement or segment further, so a
 * restore continued call after call always ends.
 */
export async function executeDatabaseRestore(
	db: D1Database,
	prepared: PreparedRestore,
	{ writer = new RestoreBatchWriter(db), keep = [], from = RESTORE_START, deadline }: RestoreRunOptions = {},
): Promise<RestorePosition | null> {
	const segments = restoreSegments(prepared);
	const context: SegmentContext = {
		writer,
		source: prepared.source,
		index: from.segment,
		from,
		reached: from,
		checkDeadline: () => {
			if (deadline !== undefined && Date.now() >= deadline) throw new Deadline();
		},
		externalAccountIds: prepared.externalAccountIds ? new Set(prepared.externalAccountIds) : null,
		reportMessages: prepared.reportMessageIds
			? { named: new Set(prepared.reportMessageIds), written: new Set() }
			: null,
		db,
	};
	try {
		for (; context.index < segments.length; context.index++) {
			const segment = segments[context.index]!;
			const next = { segment: context.index + 1, offset: null, rows: 0 };
			if (segment.kind === "deletes") {
				const emptied = prepared.tables.filter((table) => !table.merge).map((table) => table.name);
				await writeRepeatable(writer, [...planRestoreDeletes(emptied), ...(await epochBumps(db))], context);
				// Its own batches: until they are in, rows that look restored may simply be the live ones, so no probe
				// of a later batch can be trusted before them.
				await writer.flush();
			} else if (segment.kind === "kept") {
				// Their own batch too, so a probe row of the `backups` table is never one these upserts replace.
				await writer.flush();
				await writeRepeatable(writer, keep, context);
				await writer.flush();
			} else if (segment.kind === "rows") await writeRows(segment.table, context);
			else await writeBodies(segment, context);
			context.reached = next;
			context.checkDeadline();
		}
		await writer.flush();
		await renewEpochs(db);
		return null;
	} catch (error) {
		if (!(error instanceof Deadline)) throw error;
		await writer.flush();
		return context.reached;
	} finally {
		// The restore rewrites the module, storage and assistant settings behind the isolate's 30-second caches, even
		// when it fails part way.
		clearModuleStateCache();
		clearStorageConfigCache();
		clearSummaryAvailabilityCache();
	}
}

/**
 * Where an interrupted restore continues: after its pending batch if that batch's last row is there with exactly
 * the values it inserted, otherwise from before the batch. A batch without a probe holds only statements that
 * may run twice (the DELETEs, the kept upserts, the legacy body updates), so it simply runs again.
 */
export async function resolveRestoreCursor(db: D1Database, cursor: RestoreCursor): Promise<RestorePosition> {
	const { pending } = cursor;
	if (!pending?.probe) return cursor.at;
	const { probe } = pending;
	const statement = probeStatement(probe);
	const { results } = await db
		.prepare(statement.sql)
		.bind(...statement.params)
		.all<Record<string, unknown>>();
	for (const row of results) if ((await rowDigest(probe.columns, row)) === probe.digest) return pending.to;
	return cursor.at;
}
