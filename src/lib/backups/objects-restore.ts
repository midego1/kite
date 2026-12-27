import { getStorage } from "@/lib/storage";
import { createLogger } from "@/lib/logger.mjs";
import { isActiveStoreAway } from "@/lib/storage/config-utils";
import { objectClassOf } from "@/lib/storage/object-classes-utils";
import { foundOrGone, ObjectRefusedError, StorageOutOfReachError } from "@/lib/storage/out-of-reach";
import type { ObjectStore } from "@/lib/storage/types";
import type { BackupObjectsRestoreMessage, BackupObjectsRestoreRun, MissingFile } from "./objects-types";
import {
	addToSample,
	backupObjectCopyKey,
	copyMark,
	isRefusedCopy,
	isRestorableKey,
	isTryingAgain,
	manifestParts,
	MAX_RESTORE_WAITS,
	parseObjectsRun,
	RESTORE_WAIT_SECONDS,
	restoreResult,
} from "./objects-utils";
import {
	assertNoDatabaseRestore,
	changed,
	claimStep,
	copyVerified,
	enqueue,
	findObject,
	loadBackup,
	ManifestDamagedError,
	readManifest,
	readManifestPart,
	seconds,
	type Backup,
	type ReadManifestPart,
} from "./objects-store";
import { stopTryingAgain } from "./objects-copy";

const log = createLogger("backups");

/**
 * Starts putting a full backup's mail objects back. Objects that exist are never overwritten, so this is safe to run
 * on a live install: after restoring the database it brings back the files the restored messages name. Answers
 * "busy" when the files are already being copied or restored (a second click, or another admin).
 */
export async function startBackupObjectsRestore(
	env: CloudflareEnv,
	backupId: string,
): Promise<"started" | "busy" | "none"> {
	let backup = await loadBackup(env, backupId);
	if (!backup?.objectsPrefix || !backup.objectsStatus || backup.objectsStatus === "failed") return "none";
	await assertNoDatabaseRestore(env);
	const waiting = isTryingAgain(backup);
	if (backup.objectsStatus !== "completed" && !waiting) return "busy";
	const manifest = await readManifest(env, backup.objectsPrefix);
	if (!manifest) throw new Error("The mail files of this backup could not be found");
	// Only now that nothing refuses the restore, so one that cannot start leaves the copy trying again.
	if (waiting) {
		await stopTryingAgain(env, backupId);
		backup = await loadBackup(env, backupId);
		if (backup?.objectsStatus !== "completed") return "busy";
	}
	const previous = parseObjectsRun(backup.objectsCursor);
	const run: BackupObjectsRestoreRun = {
		run: "restore",
		step: (previous?.step ?? 0) + 1,
		part: 1,
		restored: 0,
		present: 0,
		failed: 0,
		// The row knows of parts that were written after the manifest itself could no longer be.
		parts: manifestParts(previous) ?? manifest.parts,
		total: manifest.objects + manifest.missing + manifest.failed,
		copy: copyMark(previous),
	};
	const taken = await changed(
		env,
		`UPDATE backups SET objects_status = 'restoring', objects_cursor = ?, objects_updated_at = ?
		 WHERE id = ? AND objects_status = 'completed' AND coalesce(objects_cursor, '') = ?`,
		JSON.stringify(run),
		seconds(Date.now()),
		backupId,
		backup.objectsCursor ?? "",
	);
	if (!taken) return "busy";
	await enqueue(env, { kind: "backup.objects.restore", backupId, step: run.step });
	return "started";
}

/**
 * Whether a file still exists, so that it is left alone. Only a store that is out of reach is passed over; an error
 * of any other one counts, or the backup's version would be written in front of an original that is still there. The
 * store it would be written to is always asked itself: it may have dropped out of the search a moment ago.
 */
async function isPresent(env: CloudflareEnv, target: ObjectStore, key: string): Promise<boolean> {
	return !!(await findObject(env, key)) || !!(await target.bucket.head(key));
}

type Outcome = "restored" | "present" | "failed" | "unreachable" | "absent";

/**
 * Puts one file back unless it is there. While the store it is written to is out of reach the file may still be in
 * it, so nothing is written (synced mail is never in that store, so it does not wait for it). An older store that is out of reach does not stop a restore: the file goes to the
 * current one, which overwrites nothing, and an install that lost a store for good can still get its mail back.
 */
async function restoreFile(env: CloudflareEnv, prefix: string, key: string, refused = false): Promise<Outcome> {
	const storage = await getStorage(env);
	const target = storage.storeForKey(key);
	const away = objectClassOf(key) === "mail" && isActiveStoreAway(storage.config, "mail");
	if (await isPresent(env, target, key)) return "present";
	if (away) return "unreachable";
	if (refused) return "failed";
	const copyKey = backupObjectCopyKey(prefix, key);
	const copied = await foundOrGone(env, copyKey, async () => {
		const source = await findObject(env, copyKey);
		return source ? copyVerified(source, target, copyKey, key) : null;
	});
	return copied === null ? "failed" : "restored";
}

/**
 * A file that is not in the backup by its own list. A copy that could not write its list any more may have copied it
 * all the same, so that is looked for too, unless it was `refused`; else the file is still in storage, gone, or not known while a store is out
 * of reach.
 */
async function lookForFile(env: CloudflareEnv, prefix: string, key: string, refused: boolean): Promise<Outcome> {
	if (isRestorableKey(key)) {
		const outcome = await restoreFile(env, prefix, key, refused);
		if (outcome !== "failed") return outcome;
	}
	return (await foundOrGone(env, key, () => findObject(env, key))) ? "present" : "absent";
}

const REASONS: Partial<Record<Outcome, MissingFile["why"]>> = {
	failed: "failed",
	unreachable: "unreachable",
	absent: "gone",
};

async function restorePart(
	env: CloudflareEnv,
	run: BackupObjectsRestoreRun,
	prefix: string,
	part: ReadManifestPart,
): Promise<BackupObjectsRestoreRun> {
	const tally = { restored: 0, present: 0, failed: part.unread.length, unreachable: 0, absent: 0 };
	const lost: MissingFile[] = [];
	const count = async (key: string, look: () => Promise<Outcome>) => {
		let outcome: Outcome;
		try {
			outcome = await look();
		} catch (error) {
			outcome = error instanceof StorageOutOfReachError ? "unreachable" : "failed";
			if (outcome === "failed") log.warn("backup.object_restore_failed", { prefix, error });
		}
		tally[outcome] += 1;
		const why = REASONS[outcome];
		if (why) lost.push({ key, why });
	};
	const { exact, refused } = run.copy ?? {};
	for (const { key } of part.objects)
		await count(key, () => restoreFile(env, prefix, key, isRefusedCopy(refused, key, true)));
	// Before refused copies were remembered, a file that failed may have left one behind.
	const suspect = new Set(exact ? [] : part.failed);
	for (const key of new Set([...part.failed, ...part.missing]))
		await count(key, () => lookForFile(env, prefix, key, suspect.has(key) || isRefusedCopy(refused, key, false)));
	return {
		...run,
		restored: run.restored + tally.restored,
		present: run.present + tally.present,
		failed: run.failed + tally.failed,
		unreachable: (run.unreachable ?? 0) + tally.unreachable,
		absent: (run.absent ?? 0) + tally.absent,
		sample: addToSample(run.sample, lost),
	};
}

/** Files the manifest names that the restore has no answer for yet. */
function notReached(run: BackupObjectsRestoreRun): number {
	const handled = run.restored + run.present + run.failed + (run.unreachable ?? 0) + (run.absent ?? 0);
	return Math.max(0, (run.total ?? 0) - handled);
}

type RestoreProgress = { next: BackupObjectsRestoreRun; done: boolean; interrupted?: boolean; delaySeconds?: number };

/**
 * One manifest part. While a storage the restore needs is out of reach it waits a few times; after that it goes on
 * and counts what it cannot reach, and ends when it cannot even read what the backup holds. A part that is damaged, or
 * that the store refuses for good, costs only the files it names.
 */
async function restoreStep(env: CloudflareEnv, run: BackupObjectsRestoreRun, prefix: string): Promise<RestoreProgress> {
	const { config } = await getStorage(env);
	const waits = run.waits ?? 0;
	const wait = (): RestoreProgress => ({
		next: { ...run, waits: waits + 1 },
		done: false,
		delaySeconds: RESTORE_WAIT_SECONDS,
	});
	const canWait = waits < MAX_RESTORE_WAITS;
	if (canWait && (isActiveStoreAway(config, "mail") || isActiveStoreAway(config, "backups"))) return wait();
	let parts = run.parts;
	let next = run;
	try {
		// A restore an older release started has not recorded them.
		parts ??= (await readManifest(env, prefix))?.parts ?? 0;
		if (run.part <= parts) next = await restorePart(env, run, prefix, await readManifestPart(env, prefix, run.part));
	} catch (error) {
		log.warn("backup.manifest_part_unreadable", { prefix, part: run.part, error });
		if (!(error instanceof ManifestDamagedError || error instanceof ObjectRefusedError)) {
			if (canWait) return wait();
			const unreachable = (run.unreachable ?? 0) + notReached(run);
			return { next: { ...run, unreachable }, done: true, interrupted: true };
		}
		next = { ...run, damaged: (run.damaged ?? 0) + 1 };
	}
	next = { ...next, part: run.part + 1 };
	const done = next.part > (parts ?? 0);
	if (done && next.damaged) next.failed += Math.max(1, notReached(next));
	return { next, done };
}

/** One step of a restore: one manifest part, then the next step or the result. */
export async function processRestore(env: CloudflareEnv, message: BackupObjectsRestoreMessage): Promise<void> {
	const backup = await loadBackup(env, message.backupId);
	if (!backup?.objectsPrefix) return;
	const run = await claimStep<BackupObjectsRestoreRun>(env, backup, message, { run: "restore", status: "restoring" });
	if (!run) return;
	const progress = await restoreStep(env, run, backup.objectsPrefix);
	await saveRestore(env, backup, run, progress);
}

async function saveRestore(
	env: CloudflareEnv,
	backup: Backup,
	run: BackupObjectsRestoreRun,
	progress: RestoreProgress,
) {
	const { done, interrupted, delaySeconds } = progress;
	const next = { ...progress.next, leaseUntil: undefined, step: run.step + 1 };
	const result = restoreResult(next, new Date(), interrupted);
	const saved = await changed(
		env,
		`UPDATE backups SET objects_cursor = ?, objects_status = ?, objects_restore = coalesce(?, objects_restore),
		 objects_updated_at = ? WHERE id = ? AND objects_cursor = ?`,
		JSON.stringify(next),
		done ? "completed" : "restoring",
		done ? JSON.stringify(result) : null,
		seconds(Date.now()),
		backup.id,
		JSON.stringify(run),
	);
	if (saved && !done)
		await enqueue(env, { kind: "backup.objects.restore", backupId: backup.id, step: next.step }, delaySeconds);
	if (saved && done) {
		const { sample: _sample, ...counts } = result;
		log.info("backup.objects_restored", { backupId: backup.id, ...counts });
	}
}
