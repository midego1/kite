import { databaseKey } from "@/lib/d1-session-utils";
import { createLogger } from "@/lib/logger.mjs";
import { isNoSuchTableError } from "@/lib/modules/state-utils";
import { notifyUsersOfNewMessage } from "@/lib/realtime/utils";
import { DRIVE_MAX_DEPTH } from "./name-utils";
import { driveRevisionUsers } from "./revision-utils";

const log = createLogger("drive");

/** A write `writeDriveChange` runs: any Drizzle query, or SQL with its parameters. */
export type DriveWrite = { toSQL(): { sql: string; params: unknown[] } };

export type DriveRevisionChange = {
	/** Items written (or still there after the write): their audience is raised (`driveAudience`). */
	items?: readonly string[];
	/** Users to raise as well: a user who lost a share, the owner whose usage a reservation moved. */
	users?: readonly string[];
	/** A user whose name or email changed: everyone with a share on one of their items, and they themselves. */
	ownerRenamed?: string;
};

/**
 * The users whose Drive lists can change when `change` happens, as a CTE and its parameters: the owners of the items,
 * of their ancestors and of everything below them, every user with a share on one of those, the extra users, and for
 * a renamed owner everyone with a share on one of their items. The chain covers the folder listings the items appear
 * in (a share on any ancestor applies below it), the subtree covers "Shared with me", which drops an item once a
 * folder above it is trashed. Triggers cannot do this: SQLite allows no CTE in a trigger.
 */
function audienceCte(change: DriveRevisionChange): { sql: string; params: unknown[] } {
	const roots = JSON.stringify([...new Set(change.items ?? [])]);
	const extra = JSON.stringify([...(change.users ?? []), ...(change.ownerRenamed ? [change.ownerRenamed] : [])]);
	return {
		sql: `WITH RECURSIVE
			up(id, parent_id, depth) AS (
				SELECT id, parent_id, 0 FROM drive_items WHERE id IN (SELECT value FROM json_each(?))
				UNION ALL
				SELECT d.id, d.parent_id, up.depth + 1 FROM drive_items d JOIN up ON d.id = up.parent_id WHERE up.depth < ?
			),
			down(id, depth) AS (
				SELECT id, 0 FROM drive_items WHERE id IN (SELECT value FROM json_each(?))
				UNION ALL
				SELECT d.id, down.depth + 1 FROM drive_items d JOIN down ON d.parent_id = down.id WHERE down.depth < ?
			),
			touched(id) AS (SELECT id FROM up UNION SELECT id FROM down),
			audience(user_id) AS (
				SELECT owner_id FROM drive_items WHERE id IN (SELECT id FROM touched)
				UNION SELECT user_id FROM drive_shares WHERE item_id IN (SELECT id FROM touched)
				UNION SELECT value FROM json_each(?)
				UNION SELECT s.user_id FROM drive_shares s JOIN drive_items i ON i.id = s.item_id WHERE i.owner_id = ?
			)`,
		params: [roots, DRIVE_MAX_DEPTH - 1, roots, DRIVE_MAX_DEPTH, extra, change.ownerRenamed ?? null],
	};
}

/** The users `change` would raise, read without raising them (before migration 0119, and for tests). */
async function driveAudience(env: CloudflareEnv, change: DriveRevisionChange): Promise<string[]> {
	const cte = audienceCte(change);
	const result = await env.DB.prepare(`${cte.sql} SELECT user_id FROM audience WHERE user_id IN (SELECT id FROM users)`)
		.bind(...cte.params)
		.all<{ user_id: string }>();
	return driveRevisionUsers(result.results.map((row) => row.user_id));
}

/** One statement that raises everyone in the audience of `change` by one and answers who it raised. */
function raiseStatement(change: DriveRevisionChange): { sql: string; params: unknown[] } {
	const cte = audienceCte(change);
	return {
		sql: `${cte.sql}
			INSERT INTO drive_revisions (user_id, revision, updated_at)
			SELECT user_id, 1, ? FROM audience WHERE user_id IN (SELECT id FROM users)
			ON CONFLICT(user_id) DO UPDATE SET revision = revision + 1, updated_at = excluded.updated_at
			RETURNING user_id`,
		params: [...cte.params, Math.floor(Date.now() / 1000)],
	};
}

/** Migrations only add tables, so once `drive_revisions` exists the check is skipped for the isolate's life. */
const readyDatabases = new WeakSet<object>();

async function revisionsReady(env: CloudflareEnv): Promise<boolean> {
	if (readyDatabases.has(databaseKey(env.DB))) return true;
	const row = await env.DB.prepare(
		"SELECT count(*) AS present FROM sqlite_master WHERE type = 'table' AND name = 'drive_revisions'",
	).first<{ present: number }>();
	const ready = Number(row?.present ?? 0) > 0;
	if (ready) readyDatabases.add(databaseKey(env.DB));
	return ready;
}

async function runBatch(env: CloudflareEnv, statements: readonly { sql: string; params: unknown[] }[]) {
	if (!statements.length) return [];
	return env.DB.batch(statements.map((statement) => env.DB.prepare(statement.sql).bind(...statement.params)));
}

/**
 * Runs Drive writes and the raise of everyone whose lists they can change in one batch (one transaction), so a
 * listing never reads the new rows with the old revision or the reverse, and a request that dies half way leaves
 * neither. `before` raises the audience as it was before the writes as well, for writes that take items off a chain (a
 * move, a restore to the top level, a delete forever), whose old chain's share holders see them leave. Afterwards it
 * tells everyone it raised (`module_changed` for Drive), best-effort. Answers the D1 results of `writes`, in order
 * (`results` holds the rows of a `RETURNING`).
 *
 * The one way a Drive write is made: every file that writes `drive_items`, `drive_shares` or `drive_links` calls it
 * (tests/drive-writers.test.mjs). Before migration 0119 the writes run alone and only the notice goes out.
 */
export async function writeDriveChange(
	env: CloudflareEnv,
	writes: readonly DriveWrite[],
	change: DriveRevisionChange & { before?: boolean },
): Promise<D1Result<Record<string, unknown>>[]> {
	const built = writes.map((write) => write.toSQL());
	if (!(await revisionsReady(env))) {
		const before = change.before ? await driveAudience(env, change) : [];
		const results = await runBatch(env, built);
		await notifyDriveChanged(env, driveRevisionUsers(before, await driveAudience(env, change).catch(() => [])));
		return results as D1Result<Record<string, unknown>>[];
	}
	const raise = raiseStatement(change);
	const results = await runBatch(env, [...(change.before ? [raise] : []), ...built, raise]);
	const raised = (change.before ? [results[0], results.at(-1)] : [results.at(-1)]).flatMap(
		(result) => (result?.results ?? []) as { user_id: string }[],
	);
	await notifyDriveChanged(env, driveRevisionUsers(raised.map((row) => row.user_id)));
	const first = change.before ? 1 : 0;
	return results.slice(first, first + writes.length) as D1Result<Record<string, unknown>>[];
}

/**
 * Raises the audience of `change` on its own, for a change that is not a Drive write: a new name or sign-in address
 * (the `user.identity_changed` hook). Best-effort: the core write it follows has committed, so a failure is logged;
 * the listing's ETag also changes every hour (`driveListingTagSource`), so a missed raise heals by itself.
 */
export async function bumpDriveRevisions(env: CloudflareEnv, change: DriveRevisionChange): Promise<void> {
	try {
		await writeDriveChange(env, [], change);
	} catch (error) {
		log.warn("drive.revision_failed", { error });
	}
}

async function notifyDriveChanged(env: CloudflareEnv, userIds: string[]): Promise<void> {
	if (!userIds.length) return;
	try {
		await notifyUsersOfNewMessage(env, userIds, { type: "module_changed", moduleId: "drive" });
	} catch (error) {
		log.warn("drive.realtime_failed", { error });
	}
}

export type DriveRevisionState = { epoch: string; revision: number; nextLinkExpiry: number | null };

/**
 * What a listing's ETag names besides the usage: the install's epoch, the user's revision, and the next moment a live
 * link expires on an item the user can see (an expiry changes the "shared" marker without a write). Those are the
 * links on items of the user's own and of every owner who shared something with them (an item moves only within its
 * owner's Drive, so that covers every list the user has). Null before migration 0119, when the listing hashes its own
 * body instead.
 */
export async function readDriveRevisionState(env: CloudflareEnv, userId: string): Promise<DriveRevisionState | null> {
	try {
		const row = await env.DB.prepare(
			`SELECT
				(SELECT epoch FROM drive_revision_state WHERE id = 1) AS epoch,
				(SELECT revision FROM drive_revisions WHERE user_id = ?) AS revision,
				(SELECT min(l.expires_at) FROM drive_links l JOIN drive_items i ON i.id = l.item_id
					WHERE l.revoked_at IS NULL AND l.expires_at > ?
					AND (i.owner_id = ? OR i.owner_id IN (
						SELECT si.owner_id FROM drive_shares s JOIN drive_items si ON si.id = s.item_id WHERE s.user_id = ?
					))) AS next_expiry`,
		)
			.bind(userId, Math.floor(Date.now() / 1000), userId, userId)
			.first<{ epoch: string | null; revision: number | null; next_expiry: number | null }>();
		if (!row?.epoch) return null;
		return { epoch: row.epoch, revision: Number(row.revision ?? 0), nextLinkExpiry: row.next_expiry ?? null };
	} catch (error) {
		if (isNoSuchTableError(error)) return null;
		throw error;
	}
}
