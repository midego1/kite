import type { DatabaseRecord } from "./types";

export type RestoreStatement = { sql: string; params: (string | number | null)[] };

export type RestoreBatchLimits = { maxStatements: number; maxBytes: number };

/** A backup file read by byte range: an object in storage, or bytes already in memory. */
export type BackupSource = {
	size: number;
	read(offset: number, length: number): Promise<Uint8Array>;
	/** Bytes per read; BACKUP_PAGE_SIZE when unset. */
	pageSize?: number;
};

/** "document" scans a whole backup file; "rows" scans one table's array, read back by its range. */
export type BackupScanMode = "document" | "rows";

export type BackupScanEvent =
	| { type: "member"; key: string; raw: Uint8Array }
	| { type: "tableValue"; name: string; raw: Uint8Array }
	| { type: "tablesStart" }
	| { type: "tableStart"; name: string; start: number }
	| { type: "row"; name: string; raw: Uint8Array; start: number; end: number }
	| { type: "tableEnd"; name: string; end: number };

/** Where one table's rows sit in the file: `start` is its `[`, `end` the byte after its `]`. */
export type BackupTableRange = { start: number; end: number; rows: number };

export type PreparedRestoreTable = {
	name: string;
	/** Null when the backup has no rows for the table; it is still emptied, unless `merge` is true. */
	range: BackupTableRange | null;
	columns: string[];
	/** The primary key columns, used to tell whether a batch was committed when a restore resumes. */
	primaryKey: string[];
	/** A merge table (`MERGED_ON_RESTORE`) is never emptied first, and the backup's rows are inserted with
	 * `OR IGNORE`, so a live row survives and only a key or id the live table lacks is added back. */
	merge: boolean;
};

/**
 * What a restore does with the list of backups. The list says what is in storage now, which the data of a backup
 * does not know: it names neither the backups made since nor those deleted since. So it "stays" as it is when the
 * backup is of this install. Into another one the backup's own list is merged, like the other merge tables; and it is
 * "replaced" with the list in the safety backup when a restore is undone that changed it. With that safety backup lost,
 * the list of the backup restored in its place is "added": it is not the one from before, and what is listed is there.
 */
export type RestoredBackupList = "stays" | "replaced" | "added";

/**
 * A validated backup, ready to be written table by table from its source. Plain JSON, so a restore job can keep
 * it with its state and continue in a later invocation without validating the file again.
 */
export type RestorePlan = {
	tables: PreparedRestoreTable[];
	/** The pre-0019 `message_bodies` table, merged into messages once they are restored. */
	legacyBodies: BackupTableRange | null;
	rowCount: number;
	/**
	 * The tables this restore leaves untouched (PRESERVED_ON_RESTORE, and `backups` for a backup of this install),
	 * decided before anything was written.
	 */
	preserved: string[];
	/**
	 * The connected accounts the backup restores (`external_accounts.id`); a message naming another one is restored
	 * without it (`detachMissingExternalAccount`). Absent in a plan prepared before it was recorded.
	 */
	externalAccountIds?: string[];
	/**
	 * The report messages the backup's bounced addresses name (`email_suppressions.report_message_id`); one the
	 * restore does not write is dropped from its row (`detachMissingReportMessage`). Absent in a plan prepared before
	 * it was recorded, which drops every such link.
	 */
	reportMessageIds?: string[];
};

export type PreparedRestore = RestorePlan & { source: BackupSource };

/** One step of a restore, in order: empty the tables, then each table's rows, the legacy bodies and the kept rows. */
export type RestoreSegment =
	| { kind: "deletes" }
	| { kind: "rows"; table: PreparedRestoreTable }
	| { kind: "bodies"; range: BackupTableRange; columns: string[] }
	| { kind: "kept" };

/**
 * Where a restore stands: in `segment`, after the row ending at byte `offset` (null at the segment's start), with
 * `rows` of the segment's rows written.
 */
export type RestorePosition = { segment: number; offset: number | null; rows: number };

export type RestoreProbeValue = string | number | null;

/**
 * The last row a batch inserts: found by its primary key (every inserted column for a table without one) and
 * compared by a digest of all its inserted columns, so a row someone else created under the same key while the
 * batch was lost does not pass for it.
 */
export type RestoreProbe = {
	table: string;
	key: Record<string, RestoreProbeValue>;
	columns: string[];
	digest: string;
};

/** What the writer turns into a RestoreProbe when the batch is sent. */
export type RestoreProbeSource = { table: string; row: DatabaseRecord; primaryKey: string[]; columns: Set<string> };

/**
 * A restore's checkpoint. `pending` is the batch being committed when it was written: if its probe row exists,
 * the batch was committed and the restore continues from `to`, otherwise (or when it had nothing to probe, only
 * statements that may run twice) from `at`.
 */
export type RestoreCursor = {
	at: RestorePosition;
	pending: { to: RestorePosition; probe: RestoreProbe | null } | null;
};

export type RestoreRunOptions = {
	writer?: import("./restore-writer").RestoreBatchWriter;
	/** Inserts of backup rows that must stay listed, run right after the `backups` table is restored, or at the end. */
	keep?: RestoreStatement[];
	from?: RestorePosition;
	/** Epoch ms: stop at the first batch boundary after it and return where to continue. */
	deadline?: number;
};
