import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { backups } from "@/db/schema/backups";
import { missingColumnFromError } from "@/lib/auth/user-lookup-utils";
import { selectRow } from "@/lib/db/pending-columns";
import { newId } from "@/lib/ids";
import { createLogger } from "@/lib/logger.mjs";
import { getStorage } from "@/lib/storage";
import { isActiveStoreAway } from "@/lib/storage/config-utils";
import type { Digest } from "@/lib/storage/copy-digest";
import { copyObject, CopyMismatchError, locationAwareSources } from "@/lib/storage/migration";
import { objectClassOf } from "@/lib/storage/object-classes-utils";
import { foundOrGone, StorageOutOfReachError } from "@/lib/storage/out-of-reach";
import { withoutProgress } from "@/lib/storage/progress";
import type { ObjectStore } from "@/lib/storage/types";
import type { FoundObject } from "./objects-check";
import { databaseState } from "./restore-job-store";
import type { DatabaseState } from "./restore-job-types";
import type {
	BackupObjectsCopyMessage,
	BackupObjectsCopyRun,
	BackupObjectsManifest,
	BackupObjectsManifestPart,
	BackupObjectsMessage,
	BackupObjectsRestoreMessage,
	BackupObjectsRun,
	PartNames,
} from "./objects-types";
import {
	backupObjectsManifestKey,
	backupObjectsManifestPartKey,
	endSearch,
	heldUntil,
	isTryingAgain,
	isStuckStep,
	leftBehind,
	OBJECTS_LEASE_MS,
	objectsStepAction,
	parseBackupObjectsManifestPart,
	parseObjectsRun,
	restoreResult,
	STUCK_OBJECTS_ERROR,
	takenOver,
	takeovers,
} from "./objects-utils";
import { holdStep, signOfLife, StepLetGoError } from "./objects-watch";

/** What copying, restoring and deleting a full backup's mail files share: the row's steps, the stores, the manifest. */

const log = createLogger("backups");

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
 * Ends a copy or restore whose deliveries stopped, as long as the row is what it was when it was read. A copy has
 * failed (its database backup stays usable, and Retry resumes it from its saved position); a restore goes back to
 * completed with what it did so far, so it can be started again. A copy that only tried some files again did look at
 * every file, so it is completed without them.
 */
export async function endInterruptedRun(
	env: CloudflareEnv,
	backup: Pick<Backup, "id" | "objectsStatus" | "objectsCursor">,
	now: Date,
	error: string,
): Promise<number> {
	const run = parseObjectsRun(backup.objectsCursor);
	const result = run?.run === "restore" ? restoreResult(run, now, true) : null;
	const failed = backup.objectsStatus === "copying" && !isTryingAgain(backup);
	const cursor = backup.objectsCursor;
	const ended = run?.run === "copy" && run.search ? endSearch(run) : null;
	return changed(
		env,
		`UPDATE backups SET objects_status = ?, error = coalesce(?, error), objects_restore = coalesce(?, objects_restore),
		 objects_updated_at = ?, objects_cursor = ? WHERE id = ? AND objects_status = ? AND coalesce(objects_cursor, '') = ?`,
		failed ? "failed" : "completed",
		failed ? error : null,
		result ? JSON.stringify(result) : null,
		seconds(now.getTime()),
		ended ? JSON.stringify(ended) : cursor,
		backup.id,
		backup.objectsStatus,
		cursor ?? "",
	);
}

/**
 * Takes the step for this delivery by writing its lease over the exact state it read, so two deliveries of one
 * step never run together. A delivery that finds the step held comes back once the lease runs out (the holder may
 * have died); one for a step already done is dropped. A step whose lease ran out is taken over a few times (`isStuckStep`):
 * every claim renews the heartbeat, so the check for silent copies never ends one that stops each worker.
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
	const action = objectsStepAction(run, expected.run, message.step, now, backup.objectsUpdatedAt);
	if (action === "done") return null;
	if (action === "leased") {
		await enqueue(env, message, Math.max(30, seconds(heldUntil(run!, backup.objectsUpdatedAt) - now) + 5));
		return null;
	}
	// Every delivery that gets anywhere frees the step when it saves, so this one stopped, or is very slow.
	const abandoned = !!run!.leaseUntil;
	const times = takeovers(run!) + 1;
	if (abandoned && isStuckStep(run!, times)) {
		const ended = await endInterruptedRun(env, backup, new Date(now), STUCK_OBJECTS_ERROR);
		if (ended) log.error("backup.objects_step_stuck", { backupId: backup.id, run: expected.run, step: message.step });
		return null;
	}
	const claimed = {
		...(abandoned ? { ...leftBehind(run!), ...takenOver(message.step, times) } : run!),
		leaseUntil: now + OBJECTS_LEASE_MS,
		claim: newId().slice(0, 8),
	} as T;
	const taken = await changed(
		env,
		"UPDATE backups SET objects_cursor = ?, objects_updated_at = ? WHERE id = ? AND objects_status = ? AND objects_cursor = ?",
		JSON.stringify(claimed),
		seconds(now),
		backup.id,
		expected.status,
		backup.objectsCursor,
	);
	if (!taken) return null;
	holdStep(backup.id, claimed.claim!);
	return claimed;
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

/** Every store that may have `key`, its cold location included. */
export async function sourcesOf(env: CloudflareEnv, key: string): Promise<ObjectStore[]> {
	const storage = await getStorage(env);
	return locationAwareSources(env, storage, storage.readChain(objectClassOf(key)), key);
}

/**
 * Looks for `key` in every store of its class that can be used now, its cold location included. Null does not mean
 * that the file is gone: for that, call it inside `foundOrGone`. It throws when one of those stores, or the database
 * that knows the cold location, answers an error and no other store has the file.
 */
export async function findObject(env: CloudflareEnv, key: string): Promise<FoundObject | null> {
	return findIn(await sourcesOf(env, key), key);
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
		const removed = await withoutProgress(() => removeRefused(target, targetKey, etag));
		throw new RefusedCopyError(removed, unread ? undefined : etag);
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
		signOfLife();
	} catch (cause) {
		throw new ManifestWriteError("The list of copied files could not be written", { cause });
	}
}

/** Another delivery took the step over, or the backup is gone: nothing this one does may count any more. */
export class ClaimLostError extends Error {}

/** The next delivery has the step, or gets it: this one saves nothing of it. */
export const isStepLost = (error: unknown) => error instanceof ClaimLostError || error instanceof StepLetGoError;

/** Throws unless the step is still this delivery's. */
export async function assertClaim(env: CloudflareEnv, backupId: string, run: BackupObjectsCopyRun): Promise<void> {
	const row = await env.DB.prepare(
		"SELECT 1 AS held FROM backups WHERE id = ? AND objects_status = 'copying' AND objects_cursor = ?",
	)
		.bind(backupId, JSON.stringify(run))
		.first();
	if (!row) throw new ClaimLostError("Another delivery took the copy over");
}

/** A delivery's hold on a step of a copy; `ledger` is where it notes the name of a part it writes. */
export type HeldCopy = {
	backupId: string;
	prefix: string;
	run: BackupObjectsCopyRun;
	ledger: { partNames?: PartNames; stuck?: string[] };
};

/**
 * Writes one part of the list. A delivery that lost its step finds that out first; one that loses it between that
 * look and the write could still put its older version over a newer one. So once a step was taken over, the parts that
 * delivery may write (`contested`) get a new name with each version, which only the row of whoever holds the step
 * comes to know. The version under the plain name is for an older release, which knows of no other.
 */
export async function putManifestPart(
	env: CloudflareEnv,
	{ backupId, prefix, run, ledger }: HeldCopy,
	part: number,
	value: BackupObjectsManifestPart,
	options?: { neverWritten?: boolean },
): Promise<void> {
	await assertClaim(env, backupId, run);
	if (part <= (run.contested ?? 0)) {
		const names = { ...ledger.partNames, [part]: run.claim! };
		await putManifestFile(env, backupObjectsManifestPartKey(prefix, part, names), value, options);
		ledger.partNames = names;
	}
	await putManifestFile(env, backupObjectsManifestPartKey(prefix, part), value, options);
}

/** A file of the manifest that is certainly gone or cannot be understood, so that reading it again helps nothing. */
export class ManifestDamagedError extends Error {}

/** Null only when the file is certainly not there; throws when that cannot be told (`foundOrGone`). */
async function readJson(env: CloudflareEnv, key: string): Promise<unknown> {
	const object = await foundOrGone(env, key, () => env.BUCKET.get(key));
	if (!object) return null;
	const text = await object.text();
	signOfLife();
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
 * A copy goes by the rows of the database, and a restore puts files back that those rows name, so neither is started
 * while the database is restored.
 */
export async function assertNoDatabaseRestore(env: CloudflareEnv): Promise<DatabaseState> {
	const database = await databaseState(env);
	if (database.state === "restoring")
		throw new Error("The database is being restored. Wait for it to finish, then try again.");
	return database;
}

export type ReadManifestPart = ReturnType<typeof parseBackupObjectsManifestPart>;

/** `names` are those the row of the backup knows (`BackupObjectsMark["partNames"]`). */
export async function readManifestPart(
	env: CloudflareEnv,
	prefix: string,
	part: number,
	names: PartNames | undefined,
): Promise<ReadManifestPart> {
	const value = await readJson(env, backupObjectsManifestPartKey(prefix, part, names));
	try {
		return parseBackupObjectsManifestPart(value);
	} catch (error) {
		throw new ManifestDamagedError(error instanceof Error ? error.message : undefined);
	}
}
