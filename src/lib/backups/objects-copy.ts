import { getStorage } from "@/lib/storage";
import { ATTACHMENT_OBJECT_ROWS_SQL } from "@/lib/email/attachment-storage-utils";
import { createLogger } from "@/lib/logger.mjs";
import { copyObject, matchesExisting } from "@/lib/storage/migration";
import { foundOrGone, StorageOutOfReachError } from "@/lib/storage/out-of-reach";
import type {
	BackupObjectsCopyMessage,
	BackupObjectsCopyRun,
	BackupObjectsManifest,
	BackupObjectsManifestPart,
} from "./objects-types";
import {
	advanceCopyRun,
	AGAIN_PARTS_PER_MESSAGE,
	backupObjectCopyKey,
	backupObjectsManifestKey,
	backupObjectsManifestPartKey,
	backupObjectsPrefix,
	COPY_AGAIN_DELAYS_SECONDS,
	copyMark,
	countAgainPart,
	initialCopyRun,
	isTryingAgain,
	nextAgain,
	OBJECTS_BATCH_BYTES,
	OBJECTS_BATCH_SIZE,
	parseObjectsRun,
	settleAgain,
	startAgain,
} from "./objects-utils";
import {
	assertNoDatabaseRestore,
	beforeBodyColumn,
	BODY_KEY_COLUMN,
	changed,
	claimStep,
	enqueue,
	findObject,
	loadBackup,
	putJson,
	readManifest,
	readManifestPart,
	seconds,
	type Backup,
} from "./objects-store";

const log = createLogger("backups");

const SOURCE_QUERIES = {
	messages:
		"SELECT DISTINCT raw_r2_key AS id, raw_r2_key AS key FROM messages WHERE raw_r2_key IS NOT NULL AND raw_r2_key > ?",
	attachments: `SELECT DISTINCT r2_key AS id, r2_key AS key FROM message_attachments WHERE ${ATTACHMENT_OBJECT_ROWS_SQL} AND r2_key > ?`,
	// Several messages can share one raw object (copies in other mailboxes), and several attachment rows one object
	// (a forward, a send from a draft), so both are walked by key: each is copied and counted once across all
	// batches, and the indexes on raw_r2_key and r2_key serve the order.
	// A body's key is always its own (`htmlBodyObjectKey`), whatever the column holds.
	bodies: `SELECT id, 'bodies/' || id || '.html' AS key FROM messages WHERE ${BODY_KEY_COLUMN} IS NOT NULL AND id > ?`,
};

async function readPage(
	env: CloudflareEnv,
	run: BackupObjectsCopyRun,
): Promise<{ items: { id: string; key: string }[]; exhausted: boolean }> {
	const query = async () =>
		(
			await env.DB.prepare(`${SOURCE_QUERIES[run.source]} ORDER BY id LIMIT ?`)
				.bind(run.after ?? "", OBJECTS_BATCH_SIZE)
				.all<{ id: string; key: string }>()
		).results ?? [];
	const results = await beforeBodyColumn(query, async () => []);
	return { items: results, exhausted: results.length < OBJECTS_BATCH_SIZE };
}

/**
 * Copies one file into the backup and answers its size, or null when it is really gone. Throws when it could not be
 * read or written, `StorageOutOfReachError` when a store it may be in is out of reach.
 */
async function copyFile(env: CloudflareEnv, prefix: string, key: string): Promise<number | null> {
	const copyKey = backupObjectCopyKey(prefix, key);
	const copied = await foundOrGone(env, key, async () => {
		const source = await findObject(env, "mail", key);
		if (!source) return null;
		const target = (await getStorage(env)).storeForKey(copyKey);
		const existing = await target.bucket.head(copyKey);
		return matchesExisting(source.head, existing, source.store.id, target.id)
			? existing!.size
			: copyObject(source.store, source.head, target, key, copyKey);
	});
	if (copied !== null) return copied;
	// Gone from storage since an earlier try copied it: the backup holds it all the same.
	return (await foundOrGone(env, copyKey, () => findObject(env, "backups", copyKey)))?.head.size ?? null;
}

/**
 * Copies one batch. An object already copied with the same size (a resumed or repeated batch) is not copied again,
 * a key named twice is copied once, and an object that cannot be read, reached or written is recorded as failed
 * while the rest of the batch goes on. `rest` are the keys left when the batch reached its size.
 */
async function copyBatch(env: CloudflareEnv, prefix: string, items: { id: string; key: string }[]) {
	const part: BackupObjectsManifestPart = { objects: [], missing: [], failed: [], unreachable: [] };
	const seen = new Set<string>();
	let bytes = 0;
	let handled = 0;
	for (const item of items) {
		if (bytes >= OBJECTS_BATCH_BYTES) break;
		handled++;
		if (seen.has(item.key)) continue;
		seen.add(item.key);
		try {
			const size = await copyFile(env, prefix, item.key);
			if (size === null) part.missing.push(item.key);
			else {
				part.objects.push({ key: item.key, size });
				bytes += size;
			}
		} catch (error) {
			part.failed.push(item.key);
			if (error instanceof StorageOutOfReachError) part.unreachable!.push(item.key);
			else log.warn("backup.object_copy_failed", { prefix, error });
		}
	}
	if (part.unreachable!.length) log.warn("backup.objects_unreachable", { prefix, count: part.unreachable!.length });
	return { part, bytes, lastId: items[handled - 1]?.id ?? null, rest: items.slice(handled).map((item) => item.key) };
}

type Progress = { next: BackupObjectsCopyRun; done: boolean; delaySeconds?: number };

/** One batch of the walk through the database. */
async function walkStep(env: CloudflareEnv, run: BackupObjectsCopyRun, prefix: string): Promise<Progress> {
	const page = await readPage(env, run);
	const { part, bytes, lastId, rest } = await copyBatch(env, prefix, page.items);
	if (part.objects.length + part.missing.length + part.failed.length)
		await putJson(env, backupObjectsManifestPartKey(prefix, run.part), part);
	return advanceCopyRun(run, { lastId, exhausted: page.exhausted && !rest.length, bytes, part });
}

/**
 * One batch of a pass over the manifest parts: skips parts with nothing left to try, then copies what one part is
 * short of and writes that part again. It goes by the manifest rather than the database, so a mail deleted since the
 * backup keeps its files in it.
 */
async function againStep(env: CloudflareEnv, run: BackupObjectsCopyRun, prefix: string): Promise<Progress> {
	let again = run.again!;
	const parts = run.part - 1;
	for (let reads = 0; again.part <= parts && reads < AGAIN_PARTS_PER_MESSAGE; reads++) {
		// Entries that cannot be read drop out here and are counted as failed when the pass ends (`settleAgain`).
		const { skipped: _skipped, ...part } = await readManifestPart(env, prefix, again.part);
		const wanted = again.recheck ? [...part.failed, ...part.missing] : part.failed;
		if (!wanted.length) {
			again = countAgainPart(again, part);
			continue;
		}
		const { part: copied, rest } = await copyBatch(
			env,
			prefix,
			wanted.map((key) => ({ id: key, key })),
		);
		const next: BackupObjectsManifestPart = {
			objects: [...part.objects, ...copied.objects],
			missing: [...(again.recheck ? [] : part.missing), ...copied.missing],
			failed: [...copied.failed, ...rest],
			unreachable: copied.unreachable,
		};
		await putJson(env, backupObjectsManifestPartKey(prefix, again.part), next);
		// A batch that reached its size copied at least one file, so coming back to this part always ends.
		if (!rest.length) again = countAgainPart(again, next);
		break;
	}
	const next: BackupObjectsCopyRun = { ...run, leaseUntil: undefined, step: run.step + 1, again };
	return again.part > parts ? { next: settleAgain(next), done: true } : { next, done: false };
}

/** A pass that cannot read or write the manifest is given up: the next one starts over, or the totals stay as they were. */
async function againStepOrGiveUp(env: CloudflareEnv, run: BackupObjectsCopyRun, prefix: string): Promise<Progress> {
	try {
		return await againStep(env, run, prefix);
	} catch (error) {
		log.warn("backup.objects_again_failed", { prefix, error });
		return { next: { ...run, leaseUntil: undefined, step: run.step + 1 }, done: true };
	}
}

/** What follows once every file was looked at: another try after a while, or the end. */
function afterPass({ next, done }: Progress): Progress {
	if (!done) return { next, done };
	const again = nextAgain(next);
	if (!again) return { next: { ...next, again: undefined }, done: true };
	return { next: { ...next, again }, done: false, delaySeconds: COPY_AGAIN_DELAYS_SECONDS[again.tries - 1] };
}

/** One step of a copy: a batch of files, then the next step, a wait to try the failed ones again, or the end. */
export async function processCopy(env: CloudflareEnv, message: BackupObjectsCopyMessage): Promise<boolean> {
	const backup = await loadBackup(env, message.backupId);
	if (!backup?.objectsPrefix) return false;
	const run = await claimStep<BackupObjectsCopyRun>(env, backup, message, { run: "copy", status: "copying" });
	if (!run) return false;
	const step = await (run.again ? againStepOrGiveUp : walkStep)(env, run, backup.objectsPrefix);
	const { next, done, delaySeconds } = afterPass(step);
	// Also before a wait, so a copy that never gets to try again can still be restored from.
	if (step.done) await writeManifest(env, backup, next);
	const saved = await saveCopy(env, backup, JSON.stringify(run), next, done ? "completed" : "copying");
	if (!saved) return false;
	if (!done) await enqueue(env, { kind: "backup.objects.copy", backupId: backup.id, step: next.step }, delaySeconds);
	else if (next.missing || next.failed)
		log.warn("backup.objects_incomplete", {
			backupId: backup.id,
			missing: next.missing,
			failed: next.failed,
			unreachable: next.unreachable ?? 0,
		});
	return done;
}

async function writeManifest(env: CloudflareEnv, backup: Backup, run: BackupObjectsCopyRun): Promise<void> {
	const manifest: BackupObjectsManifest = {
		format: "kite-backup-objects",
		version: 1,
		backupId: backup.id,
		database: backup.r2Key,
		completedAt: new Date().toISOString(),
		parts: run.part - 1,
		objects: run.count,
		bytes: run.size,
		missing: run.missing,
		failed: run.failed,
		unreachable: run.unreachable ?? 0,
		...(run.exact ? { exact: true as const } : {}),
	};
	await putJson(env, backupObjectsManifestKey(backup.objectsPrefix!), manifest);
}

/** Saves the run over the exact state it was read in, with the totals the list shows. */
function saveCopy(
	env: CloudflareEnv,
	backup: Backup,
	readCursor: string,
	next: BackupObjectsCopyRun,
	status: "copying" | "completed",
	prefix = backup.objectsPrefix,
): Promise<number> {
	return changed(
		env,
		`UPDATE backups SET objects_cursor = ?, objects_status = ?, objects_prefix = ?, objects_count = ?, objects_size = ?,
		 objects_missing = ?, objects_failed = ?, objects_updated_at = ?, error = NULL
		 WHERE id = ? AND objects_status = ? AND coalesce(objects_cursor, '') = ?`,
		JSON.stringify(next),
		status,
		prefix,
		next.count,
		next.size,
		next.missing,
		next.failed,
		seconds(Date.now()),
		backup.id,
		backup.objectsStatus,
		readCursor,
	);
}

/** Where a retry goes on, or null when there is nothing to retry. */
async function retryRun(env: CloudflareEnv, backup: Backup): Promise<BackupObjectsCopyRun | null> {
	const run = parseObjectsRun(backup.objectsCursor);
	const step = (run?.step ?? 0) + 1;
	if (backup.objectsStatus === "failed")
		return run?.run === "copy" ? { ...run, step, leaseUntil: undefined } : initialCopyRun(step);
	const mark = copyMark(run);
	const totals = { missing: backup.objectsMissing ?? 0, failed: backup.objectsFailed ?? 0 };
	if (backup.objectsStatus !== "completed" || !(totals.failed || (!mark.exact && totals.missing))) return null;
	const manifest = backup.objectsPrefix ? await readManifest(env, backup.objectsPrefix) : null;
	// Without a usable manifest the copy cannot say what it is short of, so it starts over from the database.
	if (!manifest) return initialCopyRun(step);
	return {
		...initialCopyRun(step),
		source: "bodies",
		part: manifest.parts + 1,
		count: backup.objectsCount ?? 0,
		size: backup.objectsSize ?? 0,
		...totals,
		exact: undefined,
		...mark,
		again: startAgain(mark, 0),
	};
}

/**
 * Copies a failed copy again from where it stopped, or tries the files again that a finished one could not copy (or,
 * for a copy from before Kite told the two apart, wrote down as missing). Returns false when there is nothing to
 * retry or someone else just changed the backup.
 */
export async function retryBackupObjectsCopy(env: CloudflareEnv, backupId: string): Promise<boolean> {
	const backup = await loadBackup(env, backupId);
	const next = backup ? await retryRun(env, backup) : null;
	if (!backup || !next) return false;
	await assertNoDatabaseRestore(env);
	// A copy that failed before it started has no folder yet: it gets the one it would have had.
	const prefix =
		backup.objectsPrefix ?? backupObjectsPrefix(backup.id, backup.startedAt ?? backup.createdAt ?? new Date());
	const taken = await saveCopy(env, backup, backup.objectsCursor ?? "", next, "copying", prefix);
	if (taken) await enqueue(env, { kind: "backup.objects.copy", backupId, step: next.step });
	return taken > 0;
}

/**
 * Ends a copy that has looked at every file and only waits to try some again, so a restore or a delete does not have
 * to wait for it; Retry takes those files up later. Changes nothing while a delivery is working on it.
 */
export async function stopTryingAgain(env: CloudflareEnv, backupId: string): Promise<void> {
	const backup = await loadBackup(env, backupId);
	if (!backup || !isTryingAgain(backup)) return;
	const run = parseObjectsRun(backup.objectsCursor) as BackupObjectsCopyRun;
	if (run.leaseUntil && run.leaseUntil > Date.now()) return;
	const next = { ...run, again: undefined, leaseUntil: undefined, step: run.step + 1 };
	await saveCopy(env, backup, backup.objectsCursor ?? "", next, "completed");
}
