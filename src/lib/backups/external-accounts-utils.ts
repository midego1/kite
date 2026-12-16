import type { DatabaseRecord } from "./types";

/** The columns of `external_accounts` a backup never carries: the sealed password (and, later, OAuth tokens). */
const SECRET_COLUMNS = ["secret", "oauth_refresh_token", "oauth_access_token"];

/**
 * A backup document travels (downloads, the Backups store), so connected accounts leave it without their passwords
 * (spec §10.2, decision 6): the row, its settings and its sync positions stay, the secret is empty.
 */
export function redactBackupRow(table: string, row: DatabaseRecord): DatabaseRecord {
	if (table === "external_identities") return withoutPendingCode(row);
	if (table === "drive_mounts") return { ...row, password: "" };
	if (table !== "external_accounts") return row;
	const redacted: DatabaseRecord = { ...row };
	for (const column of SECRET_COLUMNS) if (column in redacted) redacted[column] = column === "secret" ? "" : null;
	return redacted;
}

/**
 * A send-as address leaves a backup without its pending code (spec §10.3): whether and when it was verified stays, so
 * a restored account sends as it again once reconnected; one still waiting for its code needs a new one.
 */
function withoutPendingCode(row: DatabaseRecord): DatabaseRecord {
	return { ...row, code_hash: null, code_expires_at: null, attempts: 0 };
}

/** A restored connected account has no password, so it waits for its owner to reconnect it. */
export function restoredBackupRow(table: string, row: DatabaseRecord): DatabaseRecord {
	if (table === "external_identities") return withoutPendingCode(row);
	// A contact's stored name key (migration 0122) is worked out again by the release that reads it, never trusted from
	// a document another release may have written.
	if (table === "contacts" && "name_key" in row) return { ...row, name_key: null };
	// A linked WebDAV folder (migration 0107) comes back without its app password, waiting for its owner.
	if (table === "drive_mounts")
		return {
			...row,
			password: "",
			status: "auth_failed",
			last_error: "Enter the app password again after the restore",
		};
	if (table !== "external_accounts") return row;
	return {
		...redactBackupRow(table, row),
		status: "auth_failed",
		status_reason: "restored",
		last_error: "Reconnect after restore",
		lease_until: null,
	};
}

/**
 * A restored bounced address, as far as its report message goes. `email_suppressions.report_message_id` (accounts
 * group) points at `messages` (mail group), and a backup may hold a bounced address whose report it does not: one
 * that arrived while the backup was being read (tables are read one after the other). Such a row is restored without
 * its report, as deleting the report would have left it, so the restore never fails on the foreign key; the address,
 * reason and count stay. `restoredMessageIds` are the named reports the restore wrote; null (a restore prepared
 * before they were recorded) drops every link, which is always safe.
 */
export function detachMissingReportMessage(
	table: string,
	row: DatabaseRecord,
	restoredMessageIds: ReadonlySet<string> | null,
): DatabaseRecord {
	if (table !== "email_suppressions") return row;
	const reportId = row.report_message_id;
	if (reportId == null || restoredMessageIds?.has(String(reportId))) return row;
	return { ...row, report_message_id: null };
}

/**
 * A restored message row, as far as its connected account goes. `messages.external_account_id` (mail group) points at
 * `external_accounts` (accounts group). A restore inserts both from the same document, but a message may name an
 * account the document does not hold: one connected while the backup was being read (tables are read one after the
 * other), or a document whose accounts were left out. Such a message is restored without its account, as removing the
 * account would have left it (spec §6.7), so the restore never fails on the foreign key and the mail stays.
 * `accountIds` are the accounts the backup restores; null (a restore prepared before this was recorded) keeps the row.
 */
export function detachMissingExternalAccount(
	table: string,
	row: DatabaseRecord,
	accountIds: ReadonlySet<string> | null,
): DatabaseRecord {
	if (table !== "messages" || !accountIds) return row;
	const accountId = row.external_account_id;
	return accountId != null && !accountIds.has(String(accountId)) ? { ...row, external_account_id: null } : row;
}
