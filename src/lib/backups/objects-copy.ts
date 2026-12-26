import { getStorage } from "@/lib/storage";
import { ATTACHMENT_OBJECT_ROWS_SQL } from "@/lib/email/attachment-storage-utils";
import { createLogger } from "@/lib/logger.mjs";
import { isActiveStoreAway } from "@/lib/storage/config-utils";
import { matchesExisting } from "@/lib/storage/migration";
import { foundOrGone, StorageOutOfReachError } from "@/lib/storage/out-of-reach";
import type {
	BackupObjectsCopyMessage,
	BackupObjectsCopyRun,
	BackupObjectsManifest,
	BackupObjectsManifestPart,
	RefusedCopies,
} from "./objects-types";
import {
	acceptCopy,
	advanceCopyRun,
	AGAIN_PARTS_PER_MESSAGE,
	backupObjectCopyKey,
	backupObjectsManifestKey,
	backupObjectsManifestPartKey,
	backupObjectsPrefix,
	COPY_LIST_ERROR,
	COPY_STEP_ERROR,
	COPY_WAIT_SECONDS,
	COPY_AGAIN_DELAYS_SECONDS,
	copyMark,
	countAgainPart,
	giveUpCopy,
	initialCopyRun,
	isExactCopy,
	isRefusedCopy,
	isTryingAgain,
	lostFiles,
	manifestParts,
	MAX_COPY_WAITS,
	moveCopyRun,
	nextAgain,
	OBJECTS_BATCH_BYTES,
	OBJECTS_BATCH_SIZE,
	parseObjectsRun,
	refuseCopy,
	settleAgain,
	startAgain,
	startRebuild,
} from "./objects-utils";
import {
	assertNoDatabaseRestore,
	beforeBodyColumn,
	BODY_KEY_COLUMN,
	changed,
	claimStep,
	copyVerified,
	enqueue,
	findObject,
	loadBackup,
	ManifestDamagedError,
	ManifestWriteError,
	putManifestFile,
	readManifest,
	readManifestPart,
	RefusedCopyError,
	seconds,
	type Backup,
} from "./objects-store";
import { mergeStep } from "./objects-rebuild";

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

/** The refused copies as a step goes on. They are kept also when the step itself fails. */
type Ledger = { refused?: RefusedCopies };

/**
 * Copies one file into the backup and answers its size, or null when it is really gone. Throws when it could not be
 * read or written, `StorageOutOfReachError` when a store it may be in is out of reach. What an earlier try copied
 * counts when the file itself is gone or cannot be looked at, unless it was refused: the backup holds it all the same.
 */
async function copyFile(env: CloudflareEnv, prefix: string, key: string, ledger: Ledger): Promise<number | null> {
	const copyKey = backupObjectCopyKey(prefix, key);
	const held = async () => {
		if (isRefusedCopy(ledger.refused, key, false)) return null;
		return (await foundOrGone(env, copyKey, () => findObject(env, copyKey)))?.head.size ?? null;
	};
	let seen = false;
	const copy = async () => {
		const source = await findObject(env, key);
		if (!source) return null;
		seen = true;
		const target = (await getStorage(env)).storeForKey(copyKey);
		const existing = await target.bucket.head(copyKey);
		const size = matchesExisting(source.head, existing, source.store.id, target.id)
			? existing!.size
			: await copyVerified(source, target, key, copyKey);
		if (size !== null) ledger.refused = acceptCopy(ledger.refused, key);
		return size;
	};
	try {
		return (await foundOrGone(env, key, copy)) ?? (await held());
	} catch (error) {
		if (error instanceof RefusedCopyError && !error.removed) ledger.refused = refuseCopy(ledger.refused, key);
		const size = seen ? null : await held().catch(() => null);
		if (size === null) throw error;
		return size;
	}
}

/**
 * Copies one batch. An object already copied with the same size (a resumed or repeated batch) is not copied again,
 * a key named twice is copied once, and an object that cannot be read, reached or written is recorded as failed
 * while the rest of the batch goes on. `rest` are the keys left when the batch reached its size.
 */
async function copyBatch(env: CloudflareEnv, prefix: string, items: { id: string; key: string }[], ledger: Ledger) {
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
			const size = await copyFile(env, prefix, item.key, ledger);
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
	return { part, lastId: items[handled - 1]?.id ?? null, rest: items.slice(handled).map((item) => item.key) };
}

type Progress = { next: BackupObjectsCopyRun; done: boolean; delaySeconds?: number; error?: string };

/** One batch of the walk through the database. */
async function walkStep(
	env: CloudflareEnv,
	run: BackupObjectsCopyRun,
	prefix: string,
	ledger: Ledger,
	fresh: boolean,
): Promise<Progress> {
	const page = await readPage(env, run);
	const { part, lastId, rest } = await copyBatch(env, prefix, page.items, ledger);
	if (part.objects.length + part.missing.length + part.failed.length)
		await putManifestFile(env, backupObjectsManifestPartKey(prefix, run.part), part, { neverWritten: fresh });
	const { next, done } = advanceCopyRun(run, { lastId, exhausted: page.exhausted && !rest.length, part });
	if (!done || !run.rebuild) return { next, done };
	return { next: { ...next, rebuild: { ...run.rebuild, walked: true } }, done: false };
}

/**
 * One batch of a pass over the manifest parts: skips parts with nothing left to try, then copies what one part is
 * short of and writes that part again. It goes by the manifest rather than the database, so a mail deleted since the
 * backup keeps its files in it. When the manifest turns out to be damaged, it is made again (`startRebuild`), once
 * for each time it was asked to try.
 */
async function againStep(
	env: CloudflareEnv,
	run: BackupObjectsCopyRun,
	prefix: string,
	ledger: Ledger,
): Promise<Progress> {
	let again = run.again!;
	const parts = run.part - 1;
	const rebuild = (): Progress => {
		log.warn("backup.manifest_damaged", { prefix, part: again.part });
		return { next: moveCopyRun(startRebuild(run), run.step + 1), done: false };
	};
	for (let reads = 0; again.part <= parts && reads < AGAIN_PARTS_PER_MESSAGE; reads++) {
		const read = await readManifestPart(env, prefix, again.part).catch((error: unknown) => {
			if (error instanceof ManifestDamagedError) return null;
			throw error;
		});
		if (!run.rebuilt && (!read || read.unread.length)) return rebuild();
		if (!read) {
			again = { ...again, part: again.part + 1 };
			continue;
		}
		// Entries that cannot be read stay in the part; they are counted as failed when the pass ends (`settleAgain`).
		const { unread, ...part } = read;
		const wanted = again.recheck ? [...part.failed, ...part.missing] : part.failed;
		if (!wanted.length) {
			again = countAgainPart(again, part);
			continue;
		}
		// Before refused copies were remembered, a file that failed may have left one behind.
		if (again.recheck) for (const key of part.failed) ledger.refused = refuseCopy(ledger.refused, key);
		const { part: copied, rest } = await copyBatch(
			env,
			prefix,
			wanted.map((key) => ({ id: key, key })),
			ledger,
		);
		const next: BackupObjectsManifestPart = {
			objects: [...part.objects, ...copied.objects],
			missing: [...(again.recheck ? [] : part.missing), ...copied.missing],
			failed: [...copied.failed, ...rest],
			unreachable: copied.unreachable,
		};
		const written = { ...next, objects: [...next.objects, ...(unread as typeof next.objects)] };
		await putManifestFile(env, backupObjectsManifestPartKey(prefix, again.part), written);
		// A batch that reached its size copied at least one file, so coming back to this part always ends.
		if (!rest.length) again = countAgainPart(again, next);
		break;
	}
	const next: BackupObjectsCopyRun = { ...moveCopyRun(run, run.step + 1), again };
	if (again.part <= parts) return { next, done: false };
	return !run.rebuilt && lostFiles(next) ? rebuild() : { next: settleAgain(next), done: true };
}

/** What follows once every file was looked at: another try after a while, or the end. */
function afterPass({ next, done }: Progress): Progress {
	if (!done) return { next, done };
	const again = nextAgain(next);
	if (!again) return { next: { ...next, again: undefined }, done: true };
	return { next: { ...next, again }, done: false, delaySeconds: COPY_AGAIN_DELAYS_SECONDS[again.tries - 1] };
}

async function nextStep(
	env: CloudflareEnv,
	backup: Backup,
	run: BackupObjectsCopyRun,
	ledger: Ledger,
): Promise<Progress> {
	const prefix = backup.objectsPrefix!;
	// Every step of a first copy so far ran once and wrote what it did, this one included.
	const fresh = run.freshAt === run.step && !parseObjectsRun(backup.objectsCursor)?.leaseUntil;
	if (run.again || run.rebuild?.walked) {
		// Its place would be taken by the default store, which may hold an older version of a part.
		if (isActiveStoreAway((await getStorage(env)).config, "backups")) throw new StorageOutOfReachError();
	}
	const progress = await (run.again
		? againStep(env, run, prefix, ledger)
		: run.rebuild?.walked
			? mergeStep(env, run, prefix)
			: walkStep(env, run, prefix, ledger, fresh));
	const after = afterPass(progress);
	// Also before a wait, so a copy that never gets to try again can still be restored from.
	if (progress.done) await writeManifest(env, backup, after.next, fresh && !run.again);
	return after;
}

/**
 * A step that cannot read or write what it needs is tried again after a while, a few times: a storage that refuses
 * every write must not keep the copy going for ever.
 */
async function nextStepOrWait(
	env: CloudflareEnv,
	backup: Backup,
	run: BackupObjectsCopyRun,
	ledger: Ledger,
): Promise<Progress> {
	try {
		return await nextStep(env, backup, run, ledger);
	} catch (error) {
		const waits = run.waits ?? 0;
		log.warn("backup.objects_step_failed", { backupId: backup.id, waits, error });
		if (waits < MAX_COPY_WAITS) {
			const next = { ...moveCopyRun(run, run.step + 1), freshAt: undefined, waits: waits + 1 };
			return { next, done: false, delaySeconds: COPY_WAIT_SECONDS };
		}
		const { next, failed } = giveUpCopy(run);
		const why = error instanceof ManifestWriteError ? COPY_LIST_ERROR : COPY_STEP_ERROR;
		return { next, done: true, ...(failed ? { error: why } : {}) };
	}
}

/** One step of a copy: a batch of files, then the next step, a wait to try the failed ones again, or the end. */
export async function processCopy(env: CloudflareEnv, message: BackupObjectsCopyMessage): Promise<boolean> {
	const backup = await loadBackup(env, message.backupId);
	if (!backup?.objectsPrefix) return false;
	const run = await claimStep<BackupObjectsCopyRun>(env, backup, message, { run: "copy", status: "copying" });
	if (!run) return false;
	const ledger: Ledger = { refused: run.refused };
	const { next: after, done, delaySeconds, error } = await nextStepOrWait(env, backup, run, ledger);
	const next = { ...after, ...ledger };
	const status = error ? "failed" : done ? "completed" : "copying";
	const saved = await saveCopy(env, backup, JSON.stringify(run), next, status, { error });
	if (!saved) return false;
	if (!done) await enqueue(env, { kind: "backup.objects.copy", backupId: backup.id, step: next.step }, delaySeconds);
	else if (error) log.error("backup.objects_given_up", { backupId: backup.id });
	else if (next.missing || next.failed)
		log.warn("backup.objects_incomplete", {
			backupId: backup.id,
			missing: next.missing,
			failed: next.failed,
			unreachable: next.unreachable ?? 0,
		});
	return done;
}

async function writeManifest(
	env: CloudflareEnv,
	backup: Backup,
	run: BackupObjectsCopyRun,
	neverWritten: boolean,
): Promise<void> {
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
		...(isExactCopy(run) ? { exact: true as const } : {}),
	};
	await putManifestFile(env, backupObjectsManifestKey(backup.objectsPrefix!), manifest, { neverWritten });
}

/**
 * Saves the run over the exact state it was read in, with the totals the list shows: while the manifest is made
 * again those from before, since the new ones are only on their way there.
 */
function saveCopy(
	env: CloudflareEnv,
	backup: Backup,
	readCursor: string,
	next: BackupObjectsCopyRun,
	status: "copying" | "completed" | "failed",
	{ prefix = backup.objectsPrefix, error = null }: { prefix?: string | null; error?: string | null } = {},
): Promise<number> {
	const totals = next.rebuild?.before ?? next;
	return changed(
		env,
		`UPDATE backups SET objects_cursor = ?, objects_status = ?, objects_prefix = ?, objects_count = ?, objects_size = ?,
		 objects_missing = ?, objects_failed = ?, objects_updated_at = ?, error = ?
		 WHERE id = ? AND objects_status = ? AND coalesce(objects_cursor, '') = ?`,
		JSON.stringify(next),
		status,
		prefix,
		totals.count,
		totals.size,
		totals.missing,
		totals.failed,
		seconds(Date.now()),
		error,
		backup.id,
		backup.objectsStatus,
		readCursor,
	);
}

async function partsInStorage(env: CloudflareEnv, backup: Backup): Promise<number> {
	return backup.objectsPrefix ? ((await readManifest(env, backup.objectsPrefix))?.parts ?? 0) : 0;
}

/** Where a retry goes on, or null when there is nothing to retry. */
async function retryRun(env: CloudflareEnv, backup: Backup): Promise<BackupObjectsCopyRun | null> {
	const run = parseObjectsRun(backup.objectsCursor);
	const step = (run?.step ?? 0) + 1;
	// A failed delivery of an earlier try may have written its part, so this is no first copy any more.
	if (backup.objectsStatus === "failed")
		return run?.run === "copy" ? { ...moveCopyRun(run, step), freshAt: undefined } : initialCopyRun(step);
	const { exact = false, unsettled, unreachable, sample, refused } = copyMark(run);
	const totals = { missing: backup.objectsMissing ?? 0, failed: backup.objectsFailed ?? 0 };
	if (backup.objectsStatus !== "completed" || !(totals.failed || (!exact && totals.missing))) return null;
	const parts = manifestParts(run) ?? (await partsInStorage(env, backup));
	// Without its parts the copy cannot say what it is short of, so it starts over from the database.
	if (!parts) return { ...initialCopyRun(step), refused };
	const next: BackupObjectsCopyRun = {
		...initialCopyRun(step),
		source: "bodies",
		part: parts + 1,
		count: backup.objectsCount ?? 0,
		size: backup.objectsSize ?? 0,
		...totals,
		unreachable,
		sample,
		refused,
		exactAt: exact ? step : undefined,
	};
	// A list that was left half made is made again; a file could be named twice in it.
	return unsettled ? startRebuild(next) : { ...next, again: startAgain(exact, 0) };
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
	const taken = await saveCopy(env, backup, backup.objectsCursor ?? "", next, "copying", { prefix });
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
	const next = { ...moveCopyRun(run, run.step + 1), again: undefined };
	await saveCopy(env, backup, backup.objectsCursor ?? "", next, "completed");
}
