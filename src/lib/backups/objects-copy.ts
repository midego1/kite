import { getStorage } from "@/lib/storage";
import { ATTACHMENT_OBJECT_ROWS_SQL } from "@/lib/email/attachment-storage-utils";
import { createLogger } from "@/lib/logger.mjs";
import { isActiveStoreAway } from "@/lib/storage/config-utils";
import { StorageOutOfReachError } from "@/lib/storage/out-of-reach";
import type {
	BackupObjectsAgain,
	BackupObjectsCopyMessage,
	BackupObjectsCopyRun,
	BackupObjectsManifest,
	BackupObjectsManifestPart,
	BackupObjectsMark,
} from "./objects-types";
import {
	advanceCopyRun,
	AGAIN_PARTS_PER_MESSAGE,
	atOnce,
	backupObjectsManifestKey,
	backupObjectsPrefix,
	COPY_LIST_ERROR,
	COPY_STEP_ERROR,
	COPY_WAIT_SECONDS,
	COPY_AGAIN_DELAYS_SECONDS,
	copyMark,
	copyStopError,
	countAgainPart,
	endSearch,
	filterPart,
	giveUpCopy,
	heldUntil,
	initialCopyRun,
	isExactCopy,
	isListUnfinished,
	isTryingAgain,
	joinParts,
	leftBehind,
	lostFiles,
	manifestParts,
	MAX_COPY_WAITS,
	moveCopyRun,
	namesFiles,
	nextAgain,
	OBJECTS_BATCH_SIZE,
	parseObjectsRun,
	refuseCopy,
	settleAgain,
	startAgain,
	startRebuild,
	STUCK_OBJECTS_ERROR,
} from "./objects-utils";
import {
	assertClaim,
	assertNoDatabaseRestore,
	beforeBodyColumn,
	BODY_KEY_COLUMN,
	changed,
	claimStep,
	endInterruptedRun,
	isStepLost,
	loadBackup,
	ManifestDamagedError,
	ManifestWriteError,
	putManifestFile,
	putManifestPart,
	readManifest,
	readManifestPart,
	seconds,
	type Backup,
	type HeldCopy,
} from "./objects-store";
import { enqueue, enqueueAgain } from "./objects-queue";
import { copyBatch, type Ledger } from "./objects-files";
import { mergeStep } from "./objects-rebuild";
import { EmptyPagesError, searchStep } from "./objects-search";
import { TooManyStuckError } from "./objects-stuck";
import { databaseState } from "./restore-job-store";
import type { DatabaseState } from "./restore-job-types";
import { isSameDatabase } from "./restore-job-utils";
import { RESTORE_POLL_SECONDS } from "./utils";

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

/** The step this delivery holds, with what it finds out about the copies. */
type Held = HeldCopy & { ledger: Ledger };

type Progress = { next: BackupObjectsCopyRun; done: boolean; delaySeconds?: number; error?: string };

/** One batch of the walk through the database. */
async function walkStep(env: CloudflareEnv, held: Held, fresh: boolean): Promise<Progress> {
	const { run, ledger } = held;
	if (run.rebuild) ledger.oddSizes ??= {};
	const page = await readPage(env, run);
	const { part, lastId, rest } = await copyBatch(env, held, page.items);
	if (namesFiles(part)) await putManifestPart(env, held, run.part, part, { neverWritten: fresh });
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
async function againStep(env: CloudflareEnv, held: Held): Promise<Progress> {
	const { run, prefix, ledger } = held;
	const most = atOnce(run, AGAIN_PARTS_PER_MESSAGE);
	let again = run.again!;
	const parts = run.part - 1;
	const rebuild = (): Progress => {
		log.warn("backup.manifest_damaged", { prefix, part: again.part });
		return { next: moveCopyRun(startRebuild(run), run.step + 1), done: false };
	};
	for (let reads = 0; again.part <= parts && reads < most; reads++) {
		const read = await readManifestPart(env, prefix, again.part, run.partNames).catch((error: unknown) => {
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
		const { failed, kept } = part;
		const looked = new Set(again.looked);
		const wanted = openFiles(part, again, looked, ledger.stuck);
		if (!wanted.length) {
			again = countAgainPart(again, part);
			continue;
		}
		// Before refused copies were remembered, a file that failed may have left one behind.
		if (again.recheck) for (const key of failed) if (!looked.has(key)) ledger.refused = refuseCopy(ledger.refused, key);
		const items = wanted.map((key) => ({ id: key, key }));
		const {
			part: copied,
			handled,
			rest,
		} = await copyBatch(env, held, items, {
			found: new Set(kept),
			sizes: new Map(part.objects.map(({ key, size }) => [key, size])),
		});
		const next = joinParts(
			filterPart(part, (key) => !handled.has(key)),
			copied,
		);
		const written = { ...next, objects: [...next.objects, ...(unread as typeof next.objects)] };
		await putManifestPart(env, held, again.part, written);
		again = rest.length ? { ...again, looked: [...looked, ...handled] } : countAgainPart(again, next);
		break;
	}
	const next: BackupObjectsCopyRun = { ...moveCopyRun(run, run.step + 1), again };
	if (again.part <= parts) return { next, done: false };
	return !run.rebuilt && lostFiles(next) ? rebuild() : { next: settleAgain(next), done: true };
}

/** The files of a part that a pass still has to look at. Those given up in this run (`stuck`) wait for the next one. */
function openFiles(
	{ failed, missing, unchecked = [], kept = [] }: BackupObjectsManifestPart,
	{ recheck }: BackupObjectsAgain,
	looked: ReadonlySet<string>,
	stuck: string[] = [],
): string[] {
	const open = [...failed, ...(recheck ? missing : []), ...unchecked, ...kept];
	return open.filter((key) => !looked.has(key) && !stuck.includes(key));
}

/** What follows once every file was looked at: another try after a while, or the end. */
function afterPass({ next, done }: Progress, { stuck }: Ledger): Progress {
	if (!done) return { next, done };
	const again = nextAgain(next, stuck);
	if (!again) return { next: { ...next, again: undefined }, done: true };
	return { next: { ...next, again }, done: false, delaySeconds: COPY_AGAIN_DELAYS_SECONDS[again.tries - 1] };
}

async function searchNextStep(env: CloudflareEnv, backup: Backup, held: Held): Promise<Progress> {
	const searched = await searchStep(env, held);
	if (searched.done) await writeManifest(env, backup, held, searched.next, false);
	return afterPass(searched, held.ledger);
}

async function nextStep(
	env: CloudflareEnv,
	backup: Backup,
	run: BackupObjectsCopyRun,
	ledger: Ledger,
): Promise<Progress> {
	const held: Held = { backupId: backup.id, prefix: backup.objectsPrefix!, run, ledger };
	// Every step of a first copy so far ran once and wrote what it did, this one included.
	const fresh = run.freshAt === run.step && !parseObjectsRun(backup.objectsCursor)?.leaseUntil;
	if (run.searchUnfinished && !run.again && !run.rebuild?.walked)
		return { next: moveCopyRun(run, run.step + 1), done: true };
	if (run.search && !run.searchUnfinished) return searchNextStep(env, backup, held);
	if (run.again || run.rebuild?.walked) {
		// Its place would be taken by the default store, which may hold an older version of a part.
		if (isActiveStoreAway((await getStorage(env)).config, "backups")) throw new StorageOutOfReachError();
	}
	const progress = await (run.again
		? againStep(env, held)
		: run.rebuild?.walked
			? mergeStep(env, held)
			: walkStep(env, held, fresh));
	// The list is made again and usable; `again` stays, for an older release that knows of no search.
	const after =
		progress.next.search && !progress.next.searchUnfinished
			? { ...progress, done: false }
			: afterPass(progress, ledger);
	// Also before a wait, so a copy that never gets to try again can still be restored from.
	if (progress.done) await writeManifest(env, backup, held, after.next, fresh && !run.again);
	return after;
}

/**
 * A step that cannot read or write what it needs is tried again after a while, a few times: a storage that refuses
 * every write must not keep the copy going for ever. Null when the step is another delivery's by now.
 */
async function nextStepOrWait(
	env: CloudflareEnv,
	backup: Backup,
	run: BackupObjectsCopyRun,
	ledger: Ledger,
): Promise<Progress | null> {
	try {
		return await nextStep(env, backup, run, ledger);
	} catch (error) {
		if (isStepLost(error)) return null;
		const waits = run.waits ?? 0;
		log.warn("backup.objects_step_failed", { backupId: backup.id, waits, error });
		const current =
			error instanceof EmptyPagesError && run.search
				? { ...run, search: { ...(error.search ?? run.search), cursor: error.cursor } }
				: run;
		const stuck = error instanceof TooManyStuckError;
		if (waits < MAX_COPY_WAITS && !stuck) {
			const next = { ...moveCopyRun(current, run.step + 1), freshAt: undefined, waits: waits + 1 };
			return { next, done: false, delaySeconds: COPY_WAIT_SECONDS };
		}
		if (current.search) {
			return afterPass({ next: endSearch(moveCopyRun(current, run.step + 1)), done: true }, ledger);
		}
		const { next, failed } = giveUpCopy(current);
		const why = stuck ? STUCK_OBJECTS_ERROR : error instanceof ManifestWriteError ? COPY_LIST_ERROR : COPY_STEP_ERROR;
		return { next, done: true, ...(failed ? { error: why } : {}) };
	}
}

/** The same step again, once the database is whole: what this one read may be half of it. Its copies stay. */
function repeatStep(run: BackupObjectsCopyRun): Progress {
	const next = { ...moveCopyRun(run, run.step + 1), freshAt: undefined, waits: run.waits };
	return { next, done: false, delaySeconds: RESTORE_POLL_SECONDS };
}

/**
 * One step of a copy: a batch of files, then the next step, a wait to try the failed ones again, or the end. It goes by
 * the rows of the database, so it waits while that is restored.
 */
export async function processCopy(env: CloudflareEnv, message: BackupObjectsCopyMessage): Promise<boolean> {
	const before = await databaseState(env);
	if (before.state === "restoring") {
		await enqueueAgain(env, message, RESTORE_POLL_SECONDS);
		return false;
	}
	const backup = await loadBackup(env, message.backupId);
	if (!backup?.objectsPrefix) return false;
	if (await stopCopy(env, backup, before)) return false;
	const run = await claimStep<BackupObjectsCopyRun>(env, backup, message, { run: "copy", status: "copying" });
	if (!run) return false;
	// A copy of the sizes: they are added to, and `run` must stay as it was read for `saveCopy` to find it.
	const oddSizes = run.oddSizes && { ...run.oddSizes };
	const { refused, refusedFrom, partNames, stuck } = run;
	const ledger: Ledger = { refused, refusedFrom, oddSizes, partNames, stuck };
	const stepped = await nextStepOrWait(env, backup, run, ledger);
	if (!stepped) return loseStep(backup);
	const progress = isSameDatabase(before, await databaseState(env)) ? stepped : repeatStep(run);
	const { next: after, done, delaySeconds, error } = progress;
	const next = { ...after, ...ledger };
	const status = error ? "failed" : done ? "completed" : "copying";
	const saved = await saveCopy(env, backup, JSON.stringify(run), next, status, { error });
	if (!saved) return loseStep(backup);
	if (!done) await enqueue(env, { kind: "backup.objects.copy", backupId: backup.id, step: next.step }, delaySeconds);
	else if (error) log.error("backup.objects_given_up", { backupId: backup.id });
	else if (next.missing || next.failed)
		log.warn("backup.objects_incomplete", {
			backupId: backup.id,
			missing: next.missing,
			failed: next.failed,
			unreachable: next.unreachable ?? 0,
			kept: next.kept ?? 0,
		});
	return done;
}

/** Ends a copy that cannot go on with the database as it is now. */
async function stopCopy(env: CloudflareEnv, backup: Backup, database: DatabaseState): Promise<boolean> {
	const run = parseObjectsRun(backup.objectsCursor);
	if (backup.objectsStatus !== "copying" || run?.run !== "copy") return false;
	const error = copyStopError(run, backup.startedAt ?? backup.createdAt, database);
	if (!error) return false;
	const ended = await endInterruptedRun(env, backup, new Date(), error);
	if (ended) log.warn("backup.objects_stopped_by_restore", { backupId: backup.id, restoreId: database.restoreId });
	return true;
}

/**
 * For a delivery that finds its step taken over, or its row gone. It removes nothing: the row is also gone while the
 * database is restored, and the delete of a backup looks for late files itself (`removeBackup`).
 */
function loseStep(backup: Backup): false {
	log.warn("backup.objects_step_lost", { backupId: backup.id });
	return false;
}

async function writeManifest(
	env: CloudflareEnv,
	backup: Backup,
	held: Held,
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
	await assertClaim(env, backup.id, held.run);
	await putManifestFile(env, backupObjectsManifestKey(held.prefix), manifest, { neverWritten });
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

/** Whether a copy that finished has files that another try may settle. */
function hasOpenFiles(backup: Backup, { exact, unchecked, ...mark }: BackupObjectsMark): boolean {
	return !!(backup.objectsFailed || unchecked || (!exact && backup.objectsMissing) || isListUnfinished(mark));
}

/** Where a retry goes on, or null when there is nothing to retry. */
async function retryRun(env: CloudflareEnv, backup: Backup): Promise<BackupObjectsCopyRun | null> {
	const run = parseObjectsRun(backup.objectsCursor);
	const step = (run?.step ?? 0) + 1;
	// A failed delivery of an earlier try may have written its part, so this is no first copy any more.
	if (backup.objectsStatus === "failed")
		return run?.run === "copy"
			? { ...moveCopyRun(leftBehind(run), step), freshAt: undefined, stuck: undefined }
			: initialCopyRun(step);
	const marks = copyMark(run);
	if (backup.objectsStatus !== "completed" || !hasOpenFiles(backup, marks)) return null;
	const { exact = false, unsettled: _unsettled, listDamaged, ...mark } = marks;
	const parts = manifestParts(run) ?? (await partsInStorage(env, backup));
	const next: BackupObjectsCopyRun = {
		...initialCopyRun(step),
		source: "bodies",
		part: parts + 1,
		count: backup.objectsCount ?? 0,
		size: backup.objectsSize ?? 0,
		missing: backup.objectsMissing ?? 0,
		failed: backup.objectsFailed ?? 0,
		...mark,
		exactAt: exact ? step : undefined,
	};
	if (marks.searchUnfinished && marks.search) return { ...next, search: marks.search, searchUnfinished: undefined };
	// Without its parts the copy cannot say what it is short of, so the list is made again from the database; so is one
	// that was left half made, in which a file could be named twice.
	return isListUnfinished(marks) || listDamaged || !parts
		? startRebuild(next)
		: { ...next, again: startAgain(exact, 0) };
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
	const database = await assertNoDatabaseRestore(env);
	const error = copyStopError(next, backup.startedAt ?? backup.createdAt, database);
	if (error) throw new Error(error);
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
	if (heldUntil(run, backup.objectsUpdatedAt) > Date.now()) return;
	const stopped = { ...moveCopyRun(leftBehind(run), run.step + 1), again: undefined };
	const next = run.search ? endSearch(stopped) : stopped;
	await saveCopy(env, backup, backup.objectsCursor ?? "", next, "completed");
}
