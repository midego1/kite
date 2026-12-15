import { createLogger } from "@/lib/logger.mjs";
import { isNoSuchTableError } from "@/lib/modules/state-utils";
import { notifyUsersOfNewMessage } from "@/lib/realtime/utils";
import { DRIVE_MAX_DEPTH } from "./name-utils";
import { driveRevisionUsers } from "./revision-utils";

const log = createLogger("drive");

/**
 * Everyone whose Drive lists can change when these items change: the owners of the items, of their ancestors and of
 * everything below them, and every user with a share on one of those. The chain covers the folder listings the items
 * appear in (a share on any ancestor applies below it), the subtree covers "Shared with me", which drops an item
 * once a folder above it is trashed. Read before a write that takes items away from a chain (a move, a restore to
 * the top level, a delete forever) and pass the result to `bumpDriveRevisions` as `users`, so the old chain's share
 * holders are raised too.
 */
export async function driveAudience(env: CloudflareEnv, itemIds: readonly string[]): Promise<string[]> {
	const ids = [...new Set(itemIds)];
	if (!ids.length) return [];
	const roots = JSON.stringify(ids);
	const result = await env.DB.prepare(
		`WITH RECURSIVE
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
			touched(id) AS (SELECT id FROM up UNION SELECT id FROM down)
		SELECT owner_id AS user_id FROM drive_items WHERE id IN (SELECT id FROM touched)
		UNION
		SELECT user_id FROM drive_shares WHERE item_id IN (SELECT id FROM touched)`,
	)
		.bind(roots, DRIVE_MAX_DEPTH - 1, roots, DRIVE_MAX_DEPTH)
		.all<{ user_id: string }>();
	return result.results.map((row) => row.user_id);
}

/** Every user with a share on an item the given user owns, whose lists show that user's name as the owner. */
async function shareHoldersOfOwner(env: CloudflareEnv, ownerId: string): Promise<string[]> {
	const result = await env.DB.prepare(
		`SELECT DISTINCT s.user_id FROM drive_shares s JOIN drive_items i ON i.id = s.item_id WHERE i.owner_id = ?`,
	)
		.bind(ownerId)
		.all<{ user_id: string }>();
	return result.results.map((row) => row.user_id);
}

export type DriveRevisionChange = {
	/** Items written (or still there after the write): their audience is raised (`driveAudience`). */
	items?: readonly string[];
	/** Users to raise as well: an audience read before the write, a user who lost a share. */
	users?: readonly string[];
	/** A user whose name or email changed: everyone with a share on one of their items, and they themselves. */
	ownerRenamed?: string;
};

/**
 * Raises the Drive revision of every user whose lists this change can alter, and tells their open apps
 * (`module_changed` for Drive). The one way a Drive write is announced: every file that writes `drive_items`,
 * `drive_shares` or `drive_links` calls it (tests/drive-writers.test.mjs). Call it after the write has committed, so a
 * listing that read the old revision also read the old rows. Best-effort: before migration 0119 only the notice
 * goes out, and a failure is logged and never fails the write that already happened (the listing's ETag still
 * hashes the usage, so a missed raise costs a stale page only until the next write).
 */
export async function bumpDriveRevisions(env: CloudflareEnv, change: DriveRevisionChange): Promise<string[]> {
	let recipients: string[] = [];
	try {
		const [audience, holders] = await Promise.all([
			driveAudience(env, change.items ?? []),
			change.ownerRenamed ? shareHoldersOfOwner(env, change.ownerRenamed) : Promise.resolve([]),
		]);
		recipients = driveRevisionUsers(audience, holders, change.users ?? [], change.ownerRenamed);
		if (!recipients.length) return [];
		await raiseRevisions(env, recipients);
	} catch (error) {
		log.warn("drive.revision_failed", { error });
	}
	await notifyDriveChanged(env, recipients);
	return recipients;
}

/** One upsert for every recipient; a missing table (before migration 0119) is not an error. */
async function raiseRevisions(env: CloudflareEnv, userIds: string[]): Promise<void> {
	try {
		await env.DB.prepare(
			`INSERT INTO drive_revisions (user_id, revision, updated_at)
			SELECT value, 1, ? FROM json_each(?) WHERE value IN (SELECT id FROM users)
			ON CONFLICT(user_id) DO UPDATE SET revision = revision + 1, updated_at = excluded.updated_at`,
		)
			.bind(Math.floor(Date.now() / 1000), JSON.stringify(userIds))
			.run();
	} catch (error) {
		if (!isNoSuchTableError(error)) throw error;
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
 * link expires (an expiry changes the "shared" marker without a write). Null before migration 0119, when the listing
 * hashes its own body instead.
 */
export async function readDriveRevisionState(env: CloudflareEnv, userId: string): Promise<DriveRevisionState | null> {
	try {
		const row = await env.DB.prepare(
			`SELECT
				(SELECT epoch FROM drive_revision_state WHERE id = 1) AS epoch,
				(SELECT revision FROM drive_revisions WHERE user_id = ?) AS revision,
				(SELECT min(expires_at) FROM drive_links WHERE revoked_at IS NULL AND expires_at > ?) AS next_expiry`,
		)
			.bind(userId, Math.floor(Date.now() / 1000))
			.first<{ epoch: string | null; revision: number | null; next_expiry: number | null }>();
		if (!row?.epoch) return null;
		return { epoch: row.epoch, revision: Number(row.revision ?? 0), nextLinkExpiry: row.next_expiry ?? null };
	} catch (error) {
		if (isNoSuchTableError(error)) return null;
		throw error;
	}
}
