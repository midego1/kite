import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { backups } from "@/db/schema/backups";
import { missingColumnFromError } from "@/lib/auth/user-lookup-utils";
import { selectRow } from "@/lib/db/pending-columns";
import { getStorage } from "@/lib/storage";
import { isActiveStoreAway } from "@/lib/storage/config-utils";
import type { Digest } from "@/lib/storage/copy-digest";
import { copyObject, CopyMismatchError, locationAwareSources } from "@/lib/storage/migration";
import { objectClassOf } from "@/lib/storage/object-classes-utils";
import { foundOrGone, StorageOutOfReachError } from "@/lib/storage/out-of-reach";
import type { ObjectStore } from "@/lib/storage/types";
import type { FoundObject } from "./objects-check";
import { readRestoreJob } from "./restore-job-store";
import { isActiveRestore } from "./restore-job-utils";
import type {
	BackupObjectsCopyMessage,
	BackupObjectsManifest,
	BackupObjectsManifestPart,
	BackupObjectsMessage,
	BackupObjectsRestoreMessage,
	BackupObjectsRun,
} from "./objects-types";
import {
	backupObjectsManifestKey,
	backupObjectsManifestPartKey,
	OBJECTS_LEASE_MS,
	objectsStepAction,
	parseBackupObjectsManifestPart,
	parseObjectsRun,
} from "./objects-utils";

/** What copying, restoring and deleting a full backup's mail files share: the row's steps, the stores, the manifest. */

/** Offloaded HTML bodies (`src/lib/email/bodies.ts`) exist from migration 0074. */
export const BODY_KEY_COLUMN = "html_body_key";
export async function beforeBodyColumn<T>(query: () => Promise<T>, whenPending: () => Promise<T>): Promise<T> {
	try {
		return await query();
	} catch (error) {
		if (missingColumnFromError(error) === BODY_KEY_COLUMN) return whenPending();
		throw error;
	}
}

export async function enqueue(env: CloudflareEnv, message: BackupObjectsMessage, delaySeconds?: number): Promise<void> {
	await env.OUTBOUND_QUEUE.send(message, delaySeconds ? { delaySeconds } : undefined);
}

/** Runs an UPDATE and answers how many rows it changed, for the compare-and-set steps below. */
export async function changed(env: CloudflareEnv, sql: string, ...params: (string | number | null)[]): Promise<number> {
	const result = await env.DB.prepare(sql)
		.bind(...params)
		.run();
	return Number(result.meta?.changes ?? 0);
}

export const seconds = (ms: number) => Math.floor(ms / 1000);

export async function loadBackup(env: CloudflareEnv, backupId: string) {
	return selectRow(getDb(env), backups, eq(backups.id, backupId));
}

export type Backup = NonNullable<Awaited<ReturnType<typeof loadBackup>>>;

/**
 * Takes the step for this delivery by writing its lease over the exact state it read, so two deliveries of one
 * step never run together. A delivery that finds the step held comes back once the lease runs out (the holder may
 * have died); one for a step already done is dropped.
 */
export async function claimStep<T extends BackupObjectsRun>(
	env: CloudflareEnv,
	backup: Backup,
	message: BackupObjectsCopyMessage | BackupObjectsRestoreMessage,
	expected: { run: T["run"]; status: "copying" | "restoring" },
): Promise<T | null> {
	if (backup.objectsStatus !== expected.status) return null;
	const run = parseObjectsRun(backup.objectsCursor);
	const now = Date.now();
	const action = objectsStepAction(run, expected.run, message.step, now);
	if (action === "done") return null;
	if (action === "leased") {
		await enqueue(env, message, Math.max(30, seconds(run!.leaseUntil! - now) + 5));
		return null;
	}
	const claimed = { ...run!, leaseUntil: now + OBJECTS_LEASE_MS } as T;
	const taken = await changed(
		env,
		"UPDATE backups SET objects_cursor = ?, objects_updated_at = ? WHERE id = ? AND objects_status = ? AND objects_cursor = ?",
		JSON.stringify(claimed),
		seconds(now),
		backup.id,
		expected.status,
		backup.objectsCursor,
	);
	return taken ? claimed : null;
}

/** The first of `stores` that has `key`. One that fails is passed over, unless no other has it: then its error counts. */
async function findIn(stores: ObjectStore[], key: string): Promise<FoundObject | null> {
	let failure: { error: unknown } | null = null;
	for (const store of stores) {
		try {
			const head = await store.bucket.head(key);
			if (head) return { store, head };
		} catch (error) {
			failure ??= { error };
		}
	}
	if (failure) throw failure.error;
	return null;
}

/**
 * Looks for `key` in every store of its class that can be used now, its cold location included. Null does not mean
 * that the file is gone: for that, call it inside `foundOrGone`. It throws when one of those stores, or the database
 * that knows the cold location, answers an error and no other store has the file.
 */
export async function findObject(env: CloudflareEnv, key: string): Promise<FoundObject | null> {
	const storage = await getStorage(env);
	return findIn(await locationAwareSources(env, storage, storage.readChain(objectClassOf(key)), key), key);
}

/**
 * A copy that does not count: its bytes are not those of the original, or that could not be told. `removed` when it is
 * certain that it is no longer there, `differs` its ETag when both were read and it is not the original.
 */
export class RefusedCopyError extends Error {
	constructor(
		readonly removed: boolean,
		readonly differs?: string,
	) {
		super("The copy could not be confirmed to hold what was sent");
	}
}

/** Removes a refused copy. Nothing else is touched: something with another ETag was written by someone else since. */
async function removeRefused(target: ObjectStore, key: string, etag: string): Promise<boolean> {
	try {
		const head = await target.bucket.head(key);
		if (head && head.etag !== etag) return false;
		if (head) await target.bucket.delete(key);
		return true;
	} catch {
		return false;
	}
}

/**
 * `copyObject`, which leaves a copy in place that it could not confirm to hold the bytes of its original, and throws.
 * One that was read and holds other bytes is removed. When one of the two could not be read, a copy in a backup stays,
 * for a later look; neither is asked a second time, as a store that hangs is waited for half a minute. One that a
 * restore just wrote is removed (`removeUnread`): the backup still has the file, and what is left in its place would
 * count as the original from then on. `sent` is what was sent; null for a file copied in parts.
 */
export async function copyVerified(
	{ store, head }: FoundObject,
	target: ObjectStore,
	key: string,
	targetKey: string,
	{ removeUnread = false }: { removeUnread?: boolean } = {},
): Promise<{ size: number; sent: Digest | null } | null> {
	let sent = null as Digest | null;
	try {
		const size = await copyObject(store, head, target, key, targetKey, { onSent: (digest) => (sent = digest) });
		return size === null ? null : { size, sent };
	} catch (error) {
		if (!(error instanceof CopyMismatchError)) throw error;
		const { etag, unread } = error;
		if (unread && !removeUnread) throw new RefusedCopyError(false);
		throw new RefusedCopyError(await removeRefused(target, targetKey, etag), unread ? undefined : etag);
	}
}

/** The list of copied files could not be written. */
export class ManifestWriteError extends Error {}

/**
 * Writes a file of the manifest to the store backups go to. While that store is out of reach the default store would
 * take its place, and an older version left in the first one would be read again later; so only a file that was
 * `neverWritten` may go there.
 */
export async function putManifestFile(
	env: CloudflareEnv,
	key: string,
	value: BackupObjectsManifest | BackupObjectsManifestPart,
	{ neverWritten = false } = {},
): Promise<void> {
	// One config for the question and the write, or the store could drop out in between.
	const storage = await getStorage(env);
	try {
		if (!neverWritten && isActiveStoreAway(storage.config, "backups")) throw new StorageOutOfReachError();
		const { bucket } = storage.storeForKey(key);
		await bucket.put(key, JSON.stringify(value), { httpMetadata: { contentType: "application/json" } });
	} catch (cause) {
		throw new ManifestWriteError("The list of copied files could not be written", { cause });
	}
}

/** A file of the manifest that is certainly gone or cannot be understood, so that reading it again helps nothing. */
export class ManifestDamagedError extends Error {}

/** Null only when the file is certainly not there; throws when that cannot be told (`foundOrGone`). */
async function readJson(env: CloudflareEnv, key: string): Promise<unknown> {
	const object = await foundOrGone(env, key, () => env.BUCKET.get(key));
	if (!object) return null;
	const text = await object.text();
	try {
		return JSON.parse(text);
	} catch {
		throw new ManifestDamagedError("The list of mail files in this backup is damaged");
	}
}

/** A manifest that names files in no part at all cannot be gone by. */
function isManifest(value: unknown): value is BackupObjectsManifest {
	const manifest = value as BackupObjectsManifest | null;
	if (manifest?.format !== "kite-backup-objects") return false;
	const { parts, objects, missing, failed } = manifest;
	if (![parts, objects, missing, failed].every((count) => Number.isSafeInteger(count) && count >= 0)) return false;
	return parts > 0 || objects + missing + failed === 0;
}

/** Null when there is certainly no usable manifest; throws when that cannot be told. */
export async function readManifest(env: CloudflareEnv, prefix: string): Promise<BackupObjectsManifest | null> {
	try {
		const manifest = await readJson(env, backupObjectsManifestKey(prefix));
		return isManifest(manifest) ? manifest : null;
	} catch (error) {
		if (error instanceof ManifestDamagedError) return null;
		throw error;
	}
}

/**
 * A restore of the database writes the row of the backup it restores back as it was when it started, so a copy or
 * restore of mail files started meanwhile would be lost halfway.
 */
export async function assertNoDatabaseRestore(env: CloudflareEnv): Promise<void> {
	const restore = await readRestoreJob(env.BUCKET);
	if (restore && isActiveRestore(restore.job))
		throw new Error("The database is being restored. Wait for it to finish, then try again.");
}

export type ReadManifestPart = ReturnType<typeof parseBackupObjectsManifestPart>;

export async function readManifestPart(env: CloudflareEnv, prefix: string, part: number): Promise<ReadManifestPart> {
	const value = await readJson(env, backupObjectsManifestPartKey(prefix, part));
	try {
		return parseBackupObjectsManifestPart(value);
	} catch (error) {
		throw new ManifestDamagedError(error instanceof Error ? error.message : undefined);
	}
}
