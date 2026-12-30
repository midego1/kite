import { getStorage } from "@/lib/storage";
import { createLogger } from "@/lib/logger.mjs";
import { isActiveStoreAway } from "@/lib/storage/config-utils";
import { objectClassOf } from "@/lib/storage/object-classes-utils";
import { foundOrGone, ObjectRefusedError, StorageOutOfReachError } from "@/lib/storage/out-of-reach";
import type { Digest } from "@/lib/storage/copy-digest";
import { withinTime } from "@/lib/storage/time-limit-utils";
import type { ObjectStore, Storage } from "@/lib/storage/types";
import type { BackupObjectsRestoreMessage, BackupObjectsRestoreRun, MissingFile } from "./objects-types";
import {
	addToSample,
	atOnce,
	backupObjectCopyKey,
	copyMark,
	isRefusedCopy,
	isRestorableKey,
	isTryingAgain,
	manifestParts,
	MAX_RESTORE_WAITS,
	parseObjectsRun,
	RESTORE_WAIT_SECONDS,
	RESTORE_TEST_PREFIX,
	restoreResult,
	restoreTestKey,
} from "./objects-utils";
import {
	assertNoDatabaseRestore,
	changed,
	claimStep,
	copyVerified,
	findObject,
	isStepLost,
	loadBackup,
	ManifestDamagedError,
	readManifest,
	readManifestPart,
	seconds,
	type Backup,
	type ReadManifestPart,
} from "./objects-store";
import { enqueue } from "./objects-queue";
import { stopTryingAgain } from "./objects-copy";
import { ANSWER_WITHIN_MS, giveUpFile, tryFile, TooManyStuckError, type Tried } from "./objects-stuck";
import { mayBegin } from "./objects-watch";
import { contentMd5, forMail, isProven, isPutBackByHead, statedMd5, type FoundObject } from "./objects-check";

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

/** `unproven`: put back, and nothing shows that its content is right. `wrongSize`: refused for its size. */
type Outcome = "restored" | "unproven" | "wrongSize" | "present" | "failed" | "unreachable" | "absent";

/**
 * How far the copy of a file may be used. `sure`: the list says that it was copied. `unchecked`: used, because it may
 * be the last copy there is, and counted apart. `refused`: only when its own checksum shows that it is right.
 */
type Trust = "sure" | "unchecked" | "refused";

/**
 * Whether what was put back is what the copy is known to hold: by the note it was made with, else by what the store of
 * the backup tells of it. The bytes were hashed on their way, so none is read again; only a file sent in parts was not.
 */
async function isRight(source: FoundObject, copyKey: string, sent: Digest | null, trust: Trust): Promise<boolean> {
	const stated = statedMd5(source.head);
	const own = contentMd5(source.head);
	if (sent) return stated ? sent.md5 === stated : trust === "sure" && (!own || sent.md5 === own);
	const disagree = !!stated && !!own && stated !== own;
	return (trust === "sure" && !disagree) || (await isProven(source, copyKey));
}

/**
 * Puts one file back unless it is there. A copy that has another size than the list gives it was cut off or changed,
 * and one that was refused is not to be trusted: both only come back when their own checksum shows that they are right. While the store it is written to is out of reach the file may still be in
 * it, so nothing is written (synced mail is never in that store, so it does not wait for it). An older store that is out of reach does not stop a restore: the file goes to the
 * current one, which overwrites nothing, and an install that lost a store for good can still get its mail back.
 */
async function restoreFile(
	env: CloudflareEnv,
	prefix: string,
	key: string,
	trust: Trust,
	listedSize?: number,
): Promise<Outcome> {
	const storage = await getStorage(env);
	const target = storage.storeForKey(key);
	const away = objectClassOf(key) === "mail" && isActiveStoreAway(storage.config, "mail");
	if (await isPresent(env, target, key)) return "present";
	if (away) return "unreachable";
	const copyKey = backupObjectCopyKey(prefix, key);
	const outcome = await foundOrGone(env, copyKey, async (): Promise<Outcome | null> => {
		const source = await findObject(env, copyKey);
		if (!source) return null;
		const wrongSize = listedSize !== undefined && source.head.size !== listedSize;
		if ((wrongSize || trust === "refused") && !(await isProven(source, copyKey)))
			return wrongSize ? "wrongSize" : "failed";
		const mail = { ...source, head: forMail(source.head) };
		const copied = await copyVerified(mail, target, copyKey, key, { removeUnread: true });
		if (!copied) return null;
		return (await isRight(source, copyKey, copied.sent, trust)) ? "restored" : "unproven";
	});
	return outcome ?? "failed";
}

/**
 * A file that is not in the backup by its own list. A copy that could not write its list any more may have copied it
 * all the same, so that is looked for too; else the file is still in storage, gone, or not known while a store is out
 * of reach.
 */
async function lookForFile(env: CloudflareEnv, prefix: string, key: string, trust: Trust): Promise<Outcome> {
	if (isRestorableKey(key)) {
		const outcome = await restoreFile(env, prefix, key, trust);
		if (outcome !== "failed") return outcome;
	}
	return (await foundOrGone(env, key, () => findObject(env, key))) ? "present" : "absent";
}

/**
 * What an earlier try put back of a file that is to be given up, by its head alone: null when nothing is there, or
 * something of another size than the backup has.
 */
async function finishedFile(
	env: CloudflareEnv,
	prefix: string,
	key: string,
	listedSize?: number,
): Promise<"restored" | "unproven" | null> {
	const { bucket } = (await getStorage(env)).storeForKey(key);
	const file = await withinTime(ANSWER_WITHIN_MS, () => bucket.head(key));
	if (!file) return null;
	const copyKey = backupObjectCopyKey(prefix, key);
	const copy = await withinTime(ANSWER_WITHIN_MS, () => findObject(env, copyKey)).catch(() => null);
	const size = copy?.head.size ?? listedSize;
	if (size !== undefined && size !== file.size) return null;
	return isPutBackByHead(file, copy?.head ?? null) ? "restored" : "unproven";
}

const REASONS: Partial<Record<Outcome, MissingFile["why"]>> = {
	wrongSize: "size",
	unreachable: "unreachable",
	absent: "gone",
};

/** The backup that is put back, and the folder of its mail files. */
type Restored = { id: string; prefix: string };

type Restoring = { key: string; doIt: () => Promise<void>; finished: () => Promise<boolean> };

function tryToRestore(
	env: CloudflareEnv,
	{ id: backupId, prefix }: Restored,
	run: BackupObjectsRestoreRun,
	{ key, doIt, finished }: Restoring,
): Promise<Tried> {
	const from = { key: backupObjectCopyKey(prefix, key), folder: backupObjectCopyKey(prefix, "") };
	const to = { key, testKey: restoreTestKey(backupId), store: (storage: Storage) => storage.storeForKey(key) };
	return tryFile(env, { backupId, run }, { key, from, to, finished }, doIt);
}

/** Test files older than this belong to no restore that is still at it. */
const RESTORE_TEST_LEFT_MS = 60 * 60 * 1000;

/**
 * Once a day: removes test files that could not be removed when they were made, the one name they all had before
 * included. Never throws; what stays goes another day.
 */
export async function clearRestoreTests(env: CloudflareEnv, now: Date): Promise<void> {
	try {
		for (const { bucket } of (await getStorage(env)).readChain("mail")) {
			await withinTime(ANSWER_WITHIN_MS, async () => {
				const page = await bucket.list?.({ prefix: RESTORE_TEST_PREFIX });
				const left = (page?.objects ?? []).filter(
					({ uploaded }) => now.getTime() - new Date(uploaded).getTime() > RESTORE_TEST_LEFT_MS,
				);
				if (left.length) await bucket.delete(left.map(({ key }) => key));
			});
		}
	} catch (error) {
		log.warn("backup.restore_tests_not_cleared", { error });
	}
}

/** How far the copies of this part can be trusted: those the list names, and those left of files it does not have. */
function trustIn(run: BackupObjectsRestoreRun, part: ReadManifestPart) {
	const { exact, unsettled, refused } = run.copy ?? {};
	const unchecked = new Set(part.unchecked);
	const trustListed = (key: string): Trust => {
		// An older release does not take a file off the refused ones when it has copied it after all.
		if (isRefusedCopy(refused, key, true)) return exact ? "refused" : "unchecked";
		// In a list that is half made again an older part may name what a newer one says failed.
		return unsettled || unchecked.has(key) ? "unchecked" : "sure";
	};
	// Before refused copies were remembered, a file that failed may have left one behind.
	const suspect = new Set(exact ? [] : part.failed);
	const trustLeft = (key: string): Trust =>
		suspect.has(key) || isRefusedCopy(refused, key, false) ? "refused" : "unchecked";
	return { trustListed, trustLeft };
}

async function restorePart(
	env: CloudflareEnv,
	run: BackupObjectsRestoreRun,
	{ id: backupId, prefix }: Restored,
	part: ReadManifestPart,
): Promise<BackupObjectsRestoreRun> {
	const from = run.within?.part === run.part ? run.within.done : 0;
	// What names no file that can be put back, counted once.
	const unusable = part.unread.length + (part.kept ?? []).filter((key) => !isRestorableKey(key)).length;
	const failed = from ? 0 : unusable;
	const tally = { restored: 0, unproven: 0, wrongSize: 0, present: 0, failed, unreachable: 0, absent: 0 };
	const lost: MissingFile[] = [];
	const count = async (key: string, look: () => Promise<Outcome>, whenFailed: MissingFile["why"] = "failed") => {
		let outcome: Outcome;
		try {
			outcome = await look();
		} catch (error) {
			outcome = error instanceof StorageOutOfReachError ? "unreachable" : "failed";
			if (outcome === "failed") log.warn("backup.object_restore_failed", { prefix, error });
		}
		tally[outcome] += 1;
		const why = outcome === "failed" ? whenFailed : REASONS[outcome];
		if (why) lost.push({ key, why });
	};
	const { trustListed, trustLeft } = trustIn(run, part);
	const files: Parameters<typeof count>[] = part.objects.map(({ key, size }) => [
		key,
		() => restoreFile(env, prefix, key, trustListed(key), size),
	]);
	for (const key of new Set([...part.failed, ...part.missing]))
		files.push([key, () => lookForFile(env, prefix, key, trustLeft(key))]);
	for (const key of (part.kept ?? []).filter(isRestorableKey))
		files.push([key, () => restoreFile(env, prefix, key, "refused"), "unverified"]);
	const most = Math.min(files.length, from + atOnce(run, files.length));
	let done = from;
	const sizes = new Map(part.objects.map(({ key, size }) => [key, size]));
	let { stuck } = run;
	for (const file of files.slice(from, most)) {
		if (!mayBegin(done - from)) break;
		done++;
		const [key] = file;
		const tried = await tryToRestore(env, { id: backupId, prefix }, run, {
			key,
			doIt: () => count(...file),
			finished: async () => {
				const outcome = await finishedFile(env, prefix, key, sizes.get(key));
				if (outcome) await count(key, async () => outcome);
				return !!outcome;
			},
		});
		if (tried === "givenUp") await count(key, async () => "failed");
		if (tried === "givenUp" || tried === "slow") stuck = giveUpFile(stuck, key);
	}
	return {
		...run,
		stuck,
		within: done < files.length ? { part: run.part, done } : undefined,
		restored: run.restored + tally.restored + tally.unproven,
		unchecked: (run.unchecked ?? 0) + tally.unproven || undefined,
		present: run.present + tally.present,
		failed: run.failed + tally.failed + tally.wrongSize,
		wrongSize: (run.wrongSize ?? 0) + tally.wrongSize || undefined,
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

type RestoreProgress = {
	next: BackupObjectsRestoreRun;
	done: boolean;
	interrupted?: boolean;
	delaySeconds?: number;
	/** At the end: the files that the damaged parts of the list named, as far as the totals tell. */
	lost?: number;
};

/** The part of the list is damaged, or its store refuses it for good. */
const isPartLost = (error: unknown) => error instanceof ManifestDamagedError || error instanceof ObjectRefusedError;

/**
 * One manifest part. While a storage the restore needs is out of reach it waits a few times; after that it goes on
 * and counts what it cannot reach, and ends when it cannot even read what the backup holds. A part that is damaged, or
 * that the store refuses for good, costs only the files it names.
 */
async function restoreStep(
	env: CloudflareEnv,
	run: BackupObjectsRestoreRun,
	backup: Restored,
): Promise<RestoreProgress> {
	const { prefix } = backup;
	const { config } = await getStorage(env);
	const waits = run.waits ?? 0;
	const wait = (): RestoreProgress => ({
		next: { ...run, waits: waits + 1 },
		done: false,
		delaySeconds: RESTORE_WAIT_SECONDS,
	});
	const canWait = waits < MAX_RESTORE_WAITS;
	const away = (["mail", "backups"] as const).some((kind) => isActiveStoreAway(config, kind));
	if (canWait && away) return wait();
	let parts = run.parts;
	let next = run;
	try {
		// A restore an older release started has not recorded them.
		parts ??= (await readManifest(env, prefix))?.parts ?? 0;
		if (run.part <= parts) {
			const part = await readManifestPart(env, prefix, run.part, run.copy?.partNames);
			next = await restorePart(env, run, backup, part);
		}
	} catch (error) {
		if (isStepLost(error)) throw error;
		log.warn("backup.manifest_part_unreadable", { prefix, part: run.part, error });
		if (!isPartLost(error)) {
			if (canWait && !(error instanceof TooManyStuckError)) return wait();
			const unreachable = (run.unreachable ?? 0) + notReached(run);
			return { next: { ...run, unreachable }, done: true, interrupted: true };
		}
		next = { ...run, within: undefined, damaged: (run.damaged ?? 0) + 1 };
	}
	if (!next.within) next = { ...next, part: run.part + 1 };
	const done = next.part > (parts ?? 0);
	const lost = done && next.damaged ? Math.max(1, notReached(next)) : 0;
	next.failed += lost;
	return { next, done, lost };
}

/** One step of a restore: one manifest part, then the next step or the result. */
export async function processRestore(env: CloudflareEnv, message: BackupObjectsRestoreMessage): Promise<void> {
	const backup = await loadBackup(env, message.backupId);
	if (!backup?.objectsPrefix) return;
	const run = await claimStep<BackupObjectsRestoreRun>(env, backup, message, { run: "restore", status: "restoring" });
	if (!run) return;
	try {
		const progress = await restoreStep(env, run, { id: backup.id, prefix: backup.objectsPrefix });
		await saveRestore(env, backup, run, progress);
	} catch (error) {
		if (!isStepLost(error)) throw error;
		log.warn("backup.objects_step_lost", { backupId: backup.id });
	}
}

async function saveRestore(
	env: CloudflareEnv,
	backup: Backup,
	run: BackupObjectsRestoreRun,
	progress: RestoreProgress,
) {
	const { done, interrupted, delaySeconds } = progress;
	const free = { leaseUntil: undefined, claim: undefined, takenOver: undefined, trying: undefined };
	const next = { ...progress.next, ...free, step: run.step + 1 };
	// A list with a damaged part is not complete any more, and Retry makes it again. Counted once.
	const lost = next.copy?.unsettled || next.copy?.listDamaged ? 0 : (progress.lost ?? 0);
	if (lost) next.copy = { ...next.copy, listDamaged: true };
	// They move from one count to another: some may have been counted as failed already, and the total stays the same.
	const count = backup.objectsCount ?? 0;
	const missing = backup.objectsMissing ?? 0;
	const fromCount = Math.min(lost, count);
	const fromMissing = Math.min(lost - fromCount, missing);
	const result = restoreResult(next, new Date(), interrupted);
	const saved = await changed(
		env,
		`UPDATE backups SET objects_cursor = ?, objects_status = ?, objects_restore = coalesce(?, objects_restore),
		 objects_count = ?, objects_missing = ?, objects_failed = ?,
		 objects_updated_at = ? WHERE id = ? AND objects_status = 'restoring' AND objects_cursor = ?`,
		JSON.stringify(next),
		done ? "completed" : "restoring",
		done ? JSON.stringify(result) : null,
		count - fromCount,
		missing - fromMissing,
		(backup.objectsFailed ?? 0) + fromCount + fromMissing,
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
