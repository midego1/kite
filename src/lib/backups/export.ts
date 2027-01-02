import type { BackupTableGroupId, DatabaseBackupDocument, DatabaseBackupTable, DatabaseRecord } from "./types";
import { dropRetiredBackupTables, isDatabaseRecord, RETIRED_BACKUP_TABLES } from "./utils";
import { BACKUP_TABLE_GROUPS, getSelectedBackupTables, isPartialBackupDocument } from "./table-groups";
import { redactBackupRow } from "./external-accounts-utils";
import {
	BackupDocumentScanner,
	INVALID_BACKUP_MESSAGE,
	memoryBackupSource,
	parseJsonBytes,
	readSourcePages,
} from "./backup-reader-utils";
import {
	legacyBodyError,
	MERGED_ON_RESTORE,
	PRESERVED_ON_RESTORE,
	preservedRestoreTables,
	restoreRowError,
} from "./restore-utils";
import { executeDatabaseRestore, restoredRow } from "./restore-engine";
import type {
	BackupSource,
	BackupTableRange,
	PreparedRestore,
	PreparedRestoreTable,
	RestoredBackupList,
} from "./restore-types";

const BACKUP_TABLES: DatabaseBackupTable[] = [
	"users",
	"user_module_access",
	"user_preferences",
	"domains",
	"mailboxes",
	"mailbox_access",
	// Connected accounts (migration 0079), before `messages` and after `mailboxes` in foreign-key order. Exported
	// without their passwords (`redactBackupRow`) and restored waiting to be reconnected.
	"external_accounts",
	"external_account_folders",
	// Send-as addresses verified with a code (migration 0089), without a pending code (`redactBackupRow`).
	"external_identities",
	// Verified extra addresses a user may send the assistant from (migration 0096). Codes are hashed and expire,
	// so restoring them is harmless.
	"assistant_sender_addresses",
	"contacts",
	"folders",
	"api_keys",
	"messages",
	"message_attachments",
	"composer_sends",
	"ai_assisted_drafts",
	"shared_attachment_links",
	"outbound_jobs",
	// Notes on conversations (migration 0115), after `messages` and `users`, which they reference.
	"conversation_notes",
	// Addresses a user's mail bounced from or was reported as spam by (migration 0116), after `messages`: a row names
	// the report it came from.
	"email_suppressions",
	"routing_rules",
	// One assistant address per domain (migration 0096), after routing_rules since it references domains the same way.
	"assistant_addresses",
	"webhooks",
	"webhook_deliveries",
	"sessions",
	"audit_logs",
	"backup_settings",
	"backups",
	"storage_stores",
	"storage_routes",
	// One rule and object_locations row per cold-moved key (migration 0097): a restore merges these with the
	// live rows instead of keeping or replacing them wholesale (MERGED_ON_RESTORE in restore-utils.ts).
	"storage_cold_rules",
	"object_locations",
	"app_settings",
	"agent_providers",
	"module_settings",
	"email_templates",
	"booking_events",
	"calendar_events",
	"booking_appointments",
	"finance_subscriptions",
	"finance_charges",
	"finance_payments",
	"finance_receipts",
	"finance_receipt_settings",
	"drive_items",
	"drive_shares",
	"drive_links",
	"drive_settings",
	"drive_user_quotas",
	// Linked WebDAV folders (migration 0107), exported without their app passwords (`redactBackupRow`) and restored
	// waiting for their owner to enter it again.
	"drive_mounts",
	"auto_reply_deliveries",
	"spam_token_stats",
	"spam_reputation",
	"spam_feedback",
	"screener_settings",
	"screener_senders",
	"mailbox_aliases",
	"password_reset_tokens",
	"mfa_recovery_codes",
	"login_challenges",
	// Passkeys (migration 0112): public keys and counters only, so a restored account signs in with the same passkeys.
	"passkeys",
	"mailbox_agent_settings",
	"user_ai_settings",
	"writing_style_profiles",
	"agent_conversations",
	"assistant_email_requests",
	"agent_chat_messages",
	"agent_jobs",
	"agent_draft_metadata",
	"agent_send_approvals",
	"agent_suggestions",
	"agent_actions",
	"agent_sender_policies",
	"mcp_key_mailboxes",
	"ai_usage",
];
/**
 * Tables every backup document must contain. Tables added to BACKUP_TABLES
 * after the format shipped are absent from older documents, so they stay
 * optional here and are filled in as empty on restore.
 */
const REQUIRED_BACKUP_TABLES: DatabaseBackupTable[] = [
	"users",
	"domains",
	"mailboxes",
	"mailbox_access",
	"contacts",
	"folders",
	"api_keys",
	"messages",
	"message_attachments",
	"outbound_jobs",
	"routing_rules",
	"webhooks",
	"webhook_deliveries",
	"sessions",
	"audit_logs",
	"backup_settings",
	"backups",
	"app_settings",
];

export function getBackupConfigurationStatus(_env?: CloudflareEnv) {
	return { configured: true, missing: [] };
}

/**
 * Tables D1 manages itself, which are intentionally absent from BACKUP_TABLES.
 */
const INTERNAL_TABLE_PATTERNS = ["sqlite_%", "_cf%", "messages_fts%", "calendar_events_fts%"];
/**
 * The search indexes are derived data: their triggers repopulate them as messages
 * and calendar events are restored, so they are neither exported nor part of the
 * coverage check.
 */
const INTERNAL_TABLES = [
	"d1_migrations",
	// JMAP state counters, also derived: the jmap_messages_* triggers on
	// `messages` insert and bump a row per mailbox as messages are restored.
	// Exporting it would make restore fail, since the triggers recreate these
	// primary keys before the table's own rows would be inserted.
	"jmap_mailbox_revisions",
	// The self-hosted runtime's persisted job queue (server/runtime/queue.ts).
	// Jobs point at rows and blobs of the database they were queued against,
	// so they must not be replayed into a restored one.
	"node_queue_messages",
	// Background IMAP import jobs: transient work items that hold the source
	// server's password while running and point at queue messages, so restoring
	// them would resume imports against a database they no longer match.
	"import_jobs",
	// Two-way sync's working state (migration 0093, spec §6.8): the outbox must never be replayed on a real mailbox
	// after a restore, and the mapping and pass state rebuild themselves from the raw keys.
	"external_two_way_state",
	"external_message_refs",
	"external_provider_actions",
	// The folders of a whole-account import (migration 0076): progress rows of an import_jobs row, transient with it.
	"import_job_folders",
	// Drive multipart parts of uploads in progress: the store's upload ids they
	// name do not survive a restore, so the parts would only point at nothing.
	"drive_upload_parts",
	// Leases of uploads to linked WebDAV folders in progress (migration 0107): they end with their request.
	"drive_mount_uploads",
	// Storage migration jobs: transient work that points at the live stores, so replaying one into a
	// restored database would restart a copy between stores that may no longer match.
	"storage_migrations",
	// One cold storage sweep per class (migration 0097): transient batch progress over the live stores, restarted
	// fresh by the nightly cron, so replaying it would resume a sweep against stores that may no longer match.
	"storage_cold_jobs",
	// Cold-moved copies the orphan sweep is deciding whether to delete (migration 0104): candidates against the
	// live stores at the moment they were found, meaningless once restored into a database whose own sweep has
	// not seen them, and the sweep finds any real ones again on its own.
	"storage_cold_orphans",
	// The bookkeeping of a Money Watch "Scan last 90 days" (migration 0094): a cursor over the mail it was started on,
	// meaningless in another database.
	"finance_payment_scans",
	// The bookkeeping of "Recheck authentication" on a connected account (migration 0100): a cursor over that
	// account's own mail, meaningless in another database.
	"external_account_auth_rechecks",
	// Sign-ins with Microsoft in progress (migration 0105): single-use, gone after 10 minutes, and tied to this
	// install's sessions, so a restore must never bring one back.
	"oauth_states",
	// Passkey ceremonies in progress (migration 0112): single-use challenges that expire within minutes.
	"passkey_challenges",
	// The calendar's change log and its epoch (migration 0118): derived from `calendar_events` by triggers, which log
	// the restored rows themselves, and a restore gives the epoch a new value (`CHANGE_EPOCH_TABLES`), so every app
	// fetches its calendar again instead of reading changes from before it.
	"calendar_changes",
	"calendar_change_state",
	// The mail change log, its epoch and its pruning floors (migration 0120): derived from messages, attachments,
	// folders, mailboxes and sharing by triggers, which log the restored rows themselves, and a restore gives the epoch a
	// new value (`CHANGE_EPOCH_TABLES`), so every JMAP client reads its mail again instead of changes from before it.
	"mail_changes",
	"mail_change_state",
	"mail_change_floors",
	// Drive's revision counters and their epoch (migration 0119): raised after every Drive write for the users whose
	// lists it changes, and only meaningful on this install; a restore gives the epoch a new value
	// (`CHANGE_EPOCH_TABLES`), which every Drive listing's ETag names, so no app keeps a page from before it.
	"drive_revisions",
	"drive_revision_state",
	// The time step of each user's last re-authentication code (migration 0112): replay protection for this install.
	"totp_used_steps",
	// MCP over OAuth (migration 0106): client registrations, single-use codes, grants and token hashes. They are tied
	// to this install's URL and sessions; a restore disconnects MCP apps (the grant's api_keys row comes back without
	// them and the daily pruning removes it), and they reconnect with a new sign-in.
	"mcp_oauth_clients",
	"mcp_oauth_codes",
	"mcp_oauth_grants",
	"mcp_oauth_tokens",
	// The bookkeeping of "Save receipts for existing payments" (migration 0102): a cursor over this
	// database's own finance rows, meaningless in another database.
	"finance_receipt_backfills",
	// The direct-uploads setup note and the dismissed reminder (migration 0085), the orphan scan's cursor and the
	// leftover cleanup's settings and last run (migration 0108): this deployment's own state, not user data, so a
	// restore into another install must not carry it over.
	"storage_state",
	// Usage statistics: the install id identifies this deployment, so a restore into another one must not clone it,
	// and the choice, the notice and its start day stay those of the deployment restored into.
	"telemetry_state",
	// AI summaries (migration 0072): derived from the messages and made again on demand, so a backup skips them.
	// A restore replaces the messages, whose triggers and cascades remove the old summaries with them.
	"ai_summaries",
	// Undo receipts of spam and phishing reports: transient (pruned after the 7-day undo window) and tied to
	// the toast or Activity entry that offered the undo, so a restored database starts without them.
	"spam_report_receipts",
	// Search by meaning (migration 0099): derived from the messages and rebuilt by its triggers, so a backup skips
	// them. After a restore the `AFTER INSERT` trigger queues every restored eligible message again (while the
	// feature is on); vectors of a mailbox already in both databases are overwritten, and orphans from mail not in
	// the restored database are removed by Admin's "Clear stale vectors".
	"message_embeddings",
	"message_embedding_deletes",
];

/**
 * Fails the backup when the database contains a table BACKUP_TABLES does not
 * list. Without this, a migration that adds a table silently produces backups
 * that omit it, and the omission only surfaces during a restore.
 */
export async function assertBackupTablesCoverDatabase(db: D1Database): Promise<Set<string>> {
	const databaseTables = await listApplicationTables(db);
	const covered = new Set<string>(BACKUP_TABLES);
	const unlisted = [...databaseTables].filter((name) => !covered.has(name));
	if (unlisted.length)
		throw new Error(
			`Backup aborted: ${unlisted.join(", ")} not listed in BACKUP_TABLES. Add new tables to src/lib/backups/export.ts and assign each to a group in table-groups.ts.`,
		);
	const assigned = BACKUP_TABLE_GROUPS.flatMap((group) => group.tables);
	const ungrouped = BACKUP_TABLES.filter((table) => assigned.filter((item) => item === table).length !== 1);
	const unknown = assigned.filter((table) => !covered.has(table));
	if (ungrouped.length || unknown.length)
		throw new Error(
			`Backup aborted: table groups are out of sync (${[...ungrouped, ...unknown].join(", ")}). Update src/lib/backups/table-groups.ts.`,
		);
	return databaseTables;
}

/** Rows per query while exporting; message rows carry full bodies, so a page is also bounded in bytes. */
const EXPORT_PAGE_SIZE = 100;
/**
 * Bytes of row data one page may start before it stops taking rows (a page ends with the row that crosses it,
 * and a D1 row is at most 2 MB). D1 fails a query whose result passes 50 MB, so this keeps a page far below it
 * even when the JSON encoding of the result is several times the stored text.
 */
const EXPORT_PAGE_BYTES = 4 * 1024 * 1024;
const EXPORT_ROWID_COLUMN = "__kite_rowid";
const EXPORT_SIZE_COLUMN = "__kite_size";
const EXPORT_BEFORE_COLUMN = "__kite_before";
const EXPORT_COUNT_COLUMN = "__kite_count";

function quoteIdentifier(name: string): string {
	return `\`${name.replaceAll("`", "``")}\``;
}

/** SQL for the stored bytes of one row of `table`, from the columns the database has. */
async function rowSizeSql(db: D1Database, table: string): Promise<string> {
	const { results } = await db.prepare("SELECT name FROM pragma_table_info(?)").bind(table).all<{ name: string }>();
	const parts = results.map((column) => `coalesce(length(CAST(${quoteIdentifier(column.name)} AS BLOB)), 0)`);
	return parts.length ? parts.join(" + ") : "0";
}

/**
 * One page of a table in rowid order, starting after `afterRowid` (null for the first page): up to `limit` rows,
 * cut after the row that takes the page past `EXPORT_PAGE_BYTES`. `exhausted` is true when the table has no
 * rows after this page.
 */
async function readTablePage(
	db: D1Database,
	table: string,
	sizeSql: string,
	afterRowid: number | null,
	limit = EXPORT_PAGE_SIZE,
	maxBytes = EXPORT_PAGE_BYTES,
): Promise<{ rows: DatabaseRecord[]; lastRowid: number | null; exhausted: boolean }> {
	const name = quoteIdentifier(table);
	const statement = db
		.prepare(
			`SELECT * FROM (
				SELECT *,
					sum(${EXPORT_SIZE_COLUMN}) OVER (ORDER BY ${EXPORT_ROWID_COLUMN} ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS ${EXPORT_BEFORE_COLUMN},
					count(*) OVER () AS ${EXPORT_COUNT_COLUMN}
				FROM (
					SELECT rowid AS ${EXPORT_ROWID_COLUMN}, *, (${sizeSql}) AS ${EXPORT_SIZE_COLUMN}
					FROM ${name} WHERE rowid > ? ORDER BY rowid LIMIT ?
				)
			) WHERE ${EXPORT_BEFORE_COLUMN} IS NULL OR ${EXPORT_BEFORE_COLUMN} < ? ORDER BY ${EXPORT_ROWID_COLUMN}`,
		)
		.bind(afterRowid ?? Number.MIN_SAFE_INTEGER, limit, maxBytes);
	const { results } = await statement.all<DatabaseRecord>();
	let lastRowid = afterRowid;
	let fetched = 0;
	const rows = results.map((row) => {
		const {
			[EXPORT_ROWID_COLUMN]: rowid,
			[EXPORT_SIZE_COLUMN]: _size,
			[EXPORT_BEFORE_COLUMN]: _before,
			[EXPORT_COUNT_COLUMN]: count,
			...record
		} = row;
		lastRowid = rowid as number;
		fetched = count as number;
		return record;
	});
	return { rows, lastRowid, exhausted: fetched < limit && rows.length === fetched };
}

/** Reads a table in rowid order one page at a time, so no query result holds the whole table. */
async function* readTableRows(db: D1Database, table: string): AsyncGenerator<DatabaseRecord> {
	const sizeSql = await rowSizeSql(db, table);
	let lastRowid: number | null = null;
	while (true) {
		const page = await readTablePage(db, table, sizeSql, lastRowid);
		yield* page.rows;
		lastRowid = page.lastRowid;
		if (page.exhausted || page.rows.length === 0) return;
	}
}

/**
 * Produces the backup document as JSON text in small pieces. The output is
 * byte-for-byte what JSON.stringify of a DatabaseBackupDocument would give.
 */
async function* backupDocumentChunks(
	db: D1Database,
	tables: string[],
	includedTables: string[],
	excludedGroups: BackupTableGroupId[],
	existingTables: Set<string>,
): AsyncGenerator<string> {
	yield `{"format":"kite-database-backup","version":1,"createdAt":${JSON.stringify(new Date().toISOString())},"includedTables":${JSON.stringify(includedTables)},"excludedGroups":${JSON.stringify(excludedGroups)},"tables":{`;
	for (const [index, table] of tables.entries()) {
		yield `${index ? "," : ""}${JSON.stringify(table)}:[`;
		if (existingTables.has(table)) {
			let first = true;
			for await (const row of readTableRows(db, table)) {
				yield `${first ? "" : ","}${JSON.stringify(redactBackupRow(table, row))}`;
				first = false;
			}
		}
		yield "]";
	}
	yield "}}";
}

/** The configured backup's document, streamed; tables missing from an older schema come out empty. */
export async function streamDatabaseRecords(
	db: D1Database,
	excludedGroups: BackupTableGroupId[] = [],
): Promise<AsyncGenerator<string>> {
	const databaseTables = await assertBackupTablesCoverDatabase(db);
	const selected = getSelectedBackupTables(excludedGroups);
	const includedTables = BACKUP_TABLES.filter((table) => selected.has(table));
	if (!includedTables.length) throw new Error("Select at least one backup table group");
	const knownGroups = new Set(BACKUP_TABLE_GROUPS.map((group) => group.id));
	const excluded = [...new Set(excludedGroups)].filter((group) => knownGroups.has(group));
	return backupDocumentChunks(db, includedTables, includedTables, excluded, databaseTables);
}

/**
 * A full copy of every application table that exists right now, readable by
 * restore. Unlike streamDatabaseRecords it does not insist that the schema
 * matches this release, so it can be taken before migrations run; tables
 * BACKUP_TABLES does not list are kept for manual recovery and ignored by
 * restore.
 */
export async function streamDatabaseSnapshot(db: D1Database): Promise<AsyncGenerator<string>> {
	const databaseTables = await listApplicationTables(db);
	const tables = [
		...BACKUP_TABLES,
		...[...databaseTables].filter((name) => !BACKUP_TABLES.includes(name as DatabaseBackupTable)).sort(),
	];
	return backupDocumentChunks(db, tables, [...BACKUP_TABLES], [], databaseTables);
}

async function collectChunks(chunks: AsyncIterable<string>): Promise<Uint8Array> {
	const parts: string[] = [];
	for await (const chunk of chunks) parts.push(chunk);
	return new TextEncoder().encode(parts.join(""));
}

export async function exportDatabaseRecords(
	db: D1Database,
	excludedGroups: BackupTableGroupId[] = [],
): Promise<Uint8Array> {
	return collectChunks(await streamDatabaseRecords(db, excludedGroups));
}

export async function exportDatabaseSnapshot(db: D1Database): Promise<Uint8Array> {
	return collectChunks(await streamDatabaseSnapshot(db));
}

/** Every table that holds application data, i.e. everything but SQLite, D1 and derived tables. */
export async function listApplicationTables(db: D1Database): Promise<Set<string>> {
	const conditions = [
		...INTERNAL_TABLE_PATTERNS.map((pattern) => `name NOT LIKE '${pattern}'`),
		...[...INTERNAL_TABLES, ...RETIRED_BACKUP_TABLES].map((name) => `name <> '${name}'`),
	].join(" AND ");
	const result = await db
		.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND ${conditions}`)
		.all<{ name: string }>();
	return new Set(result.results.map((row) => row.name));
}

/** The restored tables with their columns, given which tables exist and which the restore leaves alone. */
async function restoreTargets(
	db: D1Database,
	databaseTables: Set<string>,
	preserved: Set<string>,
	merge: Set<string>,
): Promise<Map<string, Omit<PreparedRestoreTable, "range">>> {
	const targets = new Map<string, Omit<PreparedRestoreTable, "range">>();
	for (const table of BACKUP_TABLES) {
		if (preserved.has(table) || !databaseTables.has(table)) continue;
		const { results } = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string; pk: number }>();
		targets.set(table, {
			name: table,
			columns: results.map((column) => column.name),
			primaryKey: results
				.filter((column) => column.pk > 0)
				.sort((left, right) => left.pk - right.pk)
				.map((column) => column.name),
			merge: merge.has(table),
		});
	}
	return targets;
}

/** Checks a row of the validation pass as the restore will insert it. */
function rowChecker(targets: Map<string, Omit<PreparedRestoreTable, "range">>) {
	const columns = new Map([...targets].map(([name, table]) => [name, new Set(table.columns)]));
	const checked = new Set<string>(BACKUP_TABLES);
	return (table: string, row: unknown): string | null => {
		if (table === "message_bodies") return legacyBodyError(row);
		if (!checked.has(table)) return null;
		if (!isDatabaseRecord(row)) return `Backup contains an invalid ${table} record`;
		const target = columns.get(table);
		return target ? restoreRowError(table, restoredRow(table, row), target) : null;
	};
}

/**
 * What stays as it is when a backup of this install is restored: the list, which says what is in storage, and how long
 * its backups are kept. With older settings beside it, the next night would delete backups that were to be kept.
 */
const LIST_TABLES = ["backups", "backup_settings"];

/**
 * Validates a backup against the current database without writing anything,
 * so an unusable file fails before any data is touched. The file is read in
 * ranged pages and only its outer structure is kept: every row is parsed and
 * checked as it would be inserted, then dropped, and each table's byte range
 * is recorded so executeDatabaseRestore can read the rows again table by table.
 *
 * `preserved` overrides which tables the restore leaves alone; a rollback passes the set the restore it undoes
 * decided on, because the half-restored database would no longer tell. `merge` overrides which tables are
 * merged instead of emptied and replaced (`MERGED_ON_RESTORE` normally; a rollback passes none, so undoing a
 * failed restore always replaces them outright instead of leaving a partial merge in place). `list` says what
 * becomes of `LIST_TABLES` when the database cannot tell (`RestoredBackupList`), for a recovery.
 */
export async function prepareDatabaseRestore(
	db: D1Database,
	content: BackupSource | ArrayBuffer | Uint8Array,
	options: { preserved?: string[]; merge?: readonly string[]; list?: RestoredBackupList } = {},
): Promise<PreparedRestore> {
	const source = "read" in content ? content : memoryBackupSource(content);
	const databaseTables = await listApplicationTables(db);
	const preserved = options.preserved ? new Set(options.preserved) : await livePreservedTables(db, databaseTables);
	const merge = new Set(options.merge ?? MERGED_ON_RESTORE);
	if (!options.merge && options.list !== "replaced") merge.add("backups");
	const isOwn = options.list === "stays" ? () => true : await ownDocumentCheck(db, databaseTables);
	const targets = await restoreTargets(db, databaseTables, preserved, merge);
	// Pass one also notes the connected accounts the backup restores, so a message naming another one is restored
	// without it instead of failing the foreign key, and the report messages its bounced addresses name.
	const externalAccountIds = new Set<string>();
	const reportMessageIds = new Set<string>();
	let own = false;
	const checkRow = rowChecker(targets);
	const { document, ranges } = await indexBackupDocument(source, (table, row) => {
		if (isDatabaseRecord(row)) {
			noteRestoreLink(table, row, externalAccountIds, reportMessageIds);
			own ||= isOwn(table, row);
		}
		return checkRow(table, row);
	});
	if (isPartialBackupDocument(document))
		throw new Error(
			"This backup contains selected table groups only. Restore requires a backup that includes every table group.",
		);
	if (own && merge.has("backups"))
		for (const table of LIST_TABLES) {
			preserved.add(table);
			targets.delete(table);
		}
	const tables: PreparedRestoreTable[] = [];
	for (const table of BACKUP_TABLES) {
		const range = ranges.get(table) ?? null;
		const target = targets.get(table);
		if (target) tables.push({ ...target, range });
		// A merge table missing from the schema (restoring into an install from before migration 0097) is
		// quietly left out rather than failing the whole restore over rows nothing here can use yet.
		else if (!preserved.has(table) && !merge.has(table) && range?.rows)
			throw new Error(`Apply pending database migrations before restoring ${table.replaceAll("_", " ")}.`);
	}
	return {
		source,
		tables,
		legacyBodies: ranges.get("message_bodies") ?? null,
		rowCount: tables.reduce((total, table) => total + (table.range?.rows ?? 0), 0),
		preserved: [...preserved],
		externalAccountIds: [...externalAccountIds],
		reportMessageIds: [...reportMessageIds],
	};
}

/** Whether a row shows that the document comes from this install: it holds a user this one has too. */
async function ownDocumentCheck(db: D1Database, databaseTables: Set<string>) {
	const { results } = databaseTables.has("users")
		? await db.prepare("SELECT id FROM users").all<{ id: string }>()
		: { results: [] };
	const users = new Set(results.map((user) => user.id));
	return (table: string, row: DatabaseRecord) => table === "users" && users.has(String(row.id));
}

function noteRestoreLink(
	table: string,
	row: DatabaseRecord,
	externalAccountIds: Set<string>,
	reportMessageIds: Set<string>,
): void {
	if (table === "external_accounts" && row.id != null) externalAccountIds.add(String(row.id));
	if (table === "email_suppressions" && row.report_message_id != null)
		reportMessageIds.add(String(row.report_message_id));
}

/** Pass one over the file: the document without its rows, and where each table's rows are. */
async function indexBackupDocument(
	source: BackupSource,
	checkRow: (table: string, row: unknown) => string | null,
): Promise<{ document: DatabaseBackupDocument; ranges: Map<string, BackupTableRange> }> {
	const scanner = new BackupDocumentScanner("document");
	const value: Record<string, unknown> = {};
	const tables: Record<string, unknown> = {};
	const ranges = new Map<string, BackupTableRange>();
	let tablesObjects = 0;
	let rowError: string | null = null;
	const claim = (record: Record<string, unknown>, key: string, entry: unknown) => {
		if (key in record) throw new Error(INVALID_BACKUP_MESSAGE);
		record[key] = entry;
	};
	for await (const page of readSourcePages(source)) {
		for (const event of scanner.push(page)) {
			if (event.type === "member") claim(value, event.key, parseJsonBytes(event.raw));
			else if (event.type === "tablesStart") {
				// A second "tables" object would otherwise be merged into the first.
				if (++tablesObjects > 1) throw new Error(INVALID_BACKUP_MESSAGE);
			} else if (event.type === "tableValue") claim(tables, event.name, parseJsonBytes(event.raw));
			else if (event.type === "tableStart") {
				claim(tables, event.name, []);
				ranges.set(event.name, { start: event.start, end: event.start, rows: 0 });
			} else if (event.type === "tableEnd") ranges.get(event.name)!.end = event.end;
			else {
				ranges.get(event.name)!.rows++;
				rowError ??= checkRow(event.name, parseJsonBytes(event.raw));
			}
		}
	}
	scanner.finish();
	if ("tables" in value) throw new Error(INVALID_BACKUP_MESSAGE);
	if (tablesObjects || Object.keys(tables).length) value.tables = tables;
	dropRetiredBackupTables(value);
	if (!isDatabaseBackupDocument(value)) throw new Error(INVALID_BACKUP_MESSAGE);
	if (rowError) throw new Error(rowError);
	return { document: value, ranges };
}

async function livePreservedTables(db: D1Database, databaseTables: Set<string>): Promise<Set<string>> {
	const counts: Record<string, number> = {};
	for (const table of PRESERVED_ON_RESTORE) {
		if (!databaseTables.has(table)) continue;
		const row = await db.prepare(`SELECT count(*) AS count FROM \`${table}\``).first<{ count: number }>();
		counts[table] = Number(row?.count ?? 0);
	}
	return preservedRestoreTables(counts);
}

/** Validates and restores a backup in one go, for callers that hold no snapshot to roll back to. */
export async function restoreDatabaseRecords(
	db: D1Database,
	content: BackupSource | ArrayBuffer | Uint8Array,
): Promise<void> {
	await executeDatabaseRestore(db, await prepareDatabaseRestore(db, content));
}

const BACKUP_FORMATS: string[] = ["kite-database-backup", "mailflare-database-backup"];

function isDatabaseBackupDocument(value: unknown): value is DatabaseBackupDocument {
	if (!value || typeof value !== "object") return false;
	const document = value as Partial<DatabaseBackupDocument>;
	if (!BACKUP_FORMATS.includes(document.format as string) || document.version !== 1 || !document.tables) return false;
	if (
		document.excludedGroups !== undefined &&
		(!Array.isArray(document.excludedGroups) || !document.excludedGroups.every((group) => typeof group === "string"))
	)
		return false;
	if (document.includedTables) {
		if (
			!Array.isArray(document.includedTables) ||
			!document.includedTables.length ||
			new Set(document.includedTables).size !== document.includedTables.length
		)
			return false;
		if (
			!document.includedTables.every(
				(table) => BACKUP_TABLES.includes(table) && Array.isArray(document.tables?.[table]),
			)
		)
			return false;
	} else if (!REQUIRED_BACKUP_TABLES.every((table) => Array.isArray(document.tables?.[table]))) return false;
	return BACKUP_TABLES.every((table) => {
		const rows = document.tables?.[table];
		return rows === undefined || Array.isArray(rows);
	});
}
