import { isMailObjectKey } from "@/lib/storage/object-classes-utils";
import type { DatabaseState } from "./restore-job-types";
import { HALF_DATABASE_ERROR, REPLACED_DATABASE_ERROR } from "./utils";
import type {
	BackupCompleteness,
	BackupObjectsAgain,
	BackupObjectsCopyRun,
	BackupObjectSource,
	BackupObjectsManifestPart,
	BackupObjectsMark,
	BackupObjectsMessage,
	BackupObjectsRestoreResult,
	BackupObjectsRestoreRun,
	BackupObjectsRun,
	CopyTotals,
	MissingFile,
	PartNames,
	RefusedCopies,
} from "./objects-types";

const BACKUP_OBJECTS_PREFIX = "backups/objects";
const BACKUP_OBJECT_SOURCES: BackupObjectSource[] = ["messages", "attachments", "bodies"];
/**
 * Objects per queue message, and the bytes after which a message stops early. Each object costs up to about eight
 * subrequests (finding it in up to three stores, checking an earlier copy, reading and writing it), so a message
 * stays near 160 and a consumer batch of five messages well inside the 1,000 a Worker invocation may make.
 */
export const OBJECTS_BATCH_SIZE = 20;
export const OBJECTS_BATCH_BYTES = 128 * 1024 * 1024;
/** How long a delivery holds a step; a message that finds the step held is delivered again after it. */
export const OBJECTS_LEASE_MS = 10 * 60 * 1000;
/** Like an export, a copy or restore whose heartbeat is older than this was interrupted. */
const STALE_OBJECTS_AFTER_MS = 30 * 60 * 1000;
export const STALE_OBJECTS_ERROR = "Copying the mail files was interrupted before it finished";
/**
 * How often a step may be taken over from a delivery that stopped. Each time only one file or part of the list is
 * done (`atOnce`), so a step that comes further moves on, and one that ends every worker is given up. One that stops
 * at a file gets more, because it goes on without that file (`tryFile`).
 */
const MAX_TAKEOVERS = 3;
const MAX_TAKEOVERS_AT_FILE = 6;
/** How often a file is begun by itself before it is given up. */
export const MAX_FILE_TRIES = 3;
/**
 * Files one run gives up, more than a step has. Each takes about 40 minutes, so past this, most of a day, the copy or
 * restore ends as one that is stuck: that many files are not what is wrong.
 */
export const MAX_STUCK_FILES = 25;
export const STUCK_OBJECTS_ERROR = "Copying the mail files stopped several times at the same place";

/**
 * How long a copy waits before it tries the files again that it could not copy, once per entry. Each wait is well
 * under the time after which a silent copy counts as interrupted.
 */
export const COPY_AGAIN_DELAYS_SECONDS = [5 * 60, 15 * 60];
/** Manifest parts one message may read while it looks for files to try again. */
export const AGAIN_PARTS_PER_MESSAGE = 40;
/** How often, and how long, a restore waits for a storage that is out of reach before it goes on without it. */
export const MAX_RESTORE_WAITS = 3;
export const RESTORE_WAIT_SECONDS = 5 * 60;
/** How often in a row, and how long, a copy waits when it cannot write or read its own list of files. */
export const MAX_COPY_WAITS = 3;
export const COPY_WAIT_SECONDS = 5 * 60;
export const COPY_LIST_ERROR = "The list of copied files could not be written to the storage for backups";
export const COPY_STEP_ERROR = "It went wrong several times in a row";
/** Files named per kind (not copied, gone) as examples of what is missing. */
const SAMPLE_SIZE = 10;

/**
 * The raw MIME holds the attachments again, base64-encoded (4/3 of their size plus line breaks), next to the bodies
 * and roughly 2 KB of headers per message. Raw sizes are not stored, so the estimate builds them from these.
 */
const BASE64_OVERHEAD = 1.37;
const HEADER_BYTES = 2048;

/** `backups/objects/<YYYY-MM-DD>-<backup id>/`, dated by the backup's own start. */
export function backupObjectsPrefix(backupId: string, now: Date): string {
	return `${BACKUP_OBJECTS_PREFIX}/${now.toISOString().slice(0, 10)}-${backupId}/`;
}

/**
 * The two folders a backup may have: its mail files and its exports (`backupExportFolder`). Never `backups/objects/`
 * itself or anything outside the folder of one backup, hence the slash at the end.
 */
const FOLDER_PATTERN = /^backups\/(?:objects\/\d{4}-\d{2}-\d{2}-|database\/)(bak_[A-Za-z0-9_-]+)\/$/;

/** The backup whose folder this is; null for anything else, which is never deleted. */
export function backupIdOfFolder(prefix: string): string | null {
	return FOLDER_PATTERN.exec(prefix)?.[1] ?? null;
}

/** Where the copy of a mail object lives: under the backup's prefix, by its own key. */
export function backupObjectCopyKey(prefix: string, key: string): string {
	return `${prefix}files/${key}`;
}

/**
 * A small file that shows whether the backup's folder can be written. It is outside `files/`, so no list, count or
 * restore meets it, and it goes with the folder when the backup is deleted.
 */
export function backupTestKey(prefix: string): string {
	return `${prefix}healthcheck`;
}

/**
 * The same for mail that is put back. Not in a folder of mail: whoever lists one takes each file in it for mail. Each
 * backup has its own, so two restores at the same time do not read each other's.
 */
export const RESTORE_TEST_PREFIX = "healthcheck/kite-backup-restore";
export function restoreTestKey(backupId: string): string {
	return `${RESTORE_TEST_PREFIX}-${backupId}`;
}

export function backupObjectsManifestKey(prefix: string): string {
	return `${prefix}manifest.json`;
}

export function backupObjectsManifestPartKey(prefix: string, part: number, names?: PartNames): string {
	const name = names?.[part];
	return `${prefix}manifest/${String(part).padStart(6, "0")}${name ? `-${name}` : ""}.json`;
}

/** The highest part that a delivery which lost its step may still write. */
function contestedBy(run: BackupObjectsCopyRun): number | undefined {
	return run.leaseUntil ? Math.max(run.contested ?? 0, run.part) : run.contested;
}

/** The run of a delivery that stopped, or may not have, for whoever goes on with it. */
export function leftBehind<T extends BackupObjectsRun>(run: T): T {
	return run.run === "copy" ? { ...run, contested: contestedBy(run) } : run;
}

/** How often the step the run is at was taken over. */
export function takeovers(run: BackupObjectsRun): number {
	return run.takenOver?.step === run.step ? run.takenOver.times : 0;
}

/** Whether a step that is taken over for the `times`th time has stopped too many workers. */
export function isStuckStep(run: BackupObjectsRun, times: number): boolean {
	return times > (run.trying?.step === run.step ? MAX_TAKEOVERS_AT_FILE : MAX_TAKEOVERS);
}

/** Whether the step does one thing at a time: it was taken over, or one of the steps right before it was. */
export function isAlone(run: BackupObjectsRun): boolean {
	return takeovers(run) > 0 || run.step < (run.aloneUntil ?? 0);
}

/** How many files, parts or pages a step may do. */
export function atOnce(run: BackupObjectsRun, usual: number): number {
	return isAlone(run) ? Math.min(usual, 1) : usual;
}

/** The marks of a delivery that takes over a step; the files of a whole batch are then done one by one. */
export function takenOver(step: number, times: number): Pick<BackupObjectsRun, "takenOver" | "aloneUntil"> {
	return { takenOver: { step, times }, aloneUntil: step + OBJECTS_BATCH_SIZE };
}

/** A copy from the start; `fresh` for the first one of a backup, whose folder is still empty. */
export function initialCopyRun(step: number, fresh = false): BackupObjectsCopyRun {
	return {
		run: "copy",
		exactAt: step,
		...(fresh ? { freshAt: step } : {}),
		step,
		source: BACKUP_OBJECT_SOURCES[0]!,
		after: null,
		part: 1,
		count: 0,
		size: 0,
		missing: 0,
		failed: 0,
	};
}

export function isExactCopy(run: BackupObjectsCopyRun): boolean {
	return run.exactAt === run.step;
}

/** The run at another step, free for the next delivery, with the marks that hold for it now. */
export function moveCopyRun(run: BackupObjectsCopyRun, step: number): BackupObjectsCopyRun {
	const mark = (at: number | undefined) => (at === run.step ? step : undefined);
	return {
		...run,
		step,
		leaseUntil: undefined,
		claim: undefined,
		takenOver: undefined,
		trying: undefined,
		waits: undefined,
		exactAt: mark(run.exactAt),
		freshAt: mark(run.freshAt),
	};
}

/** How many manifest parts a copy wrote, as its row knows it; null when the cursor does not say. */
export function manifestParts(run: BackupObjectsRun | null): number | null {
	if (!run) return null;
	return run.run === "copy" ? run.part - 1 : (run.parts ?? null);
}

/** The files a manifest part says are not in the backup, with the reason; `exact` as in `BackupObjectsMark`. */
export function missingFilesOf(part: BackupObjectsManifestPart, exact: boolean): MissingFile[] {
	const unreachable = new Set(part.unreachable);
	return [
		...part.failed.map((key) => ({ key, why: unreachable.has(key) ? ("unreachable" as const) : ("failed" as const) })),
		...(part.kept ?? []).map((key) => ({ key, why: "unverified" as const })),
		...part.missing.map((key) => ({ key, why: exact ? ("gone" as const) : ("unknown" as const) })),
	];
}

/** Whether storage did not have the file, for certain or not, rather than that copying it went wrong. */
export function wasNotFound(file: { why: MissingFile["why"] }): boolean {
	return file.why === "gone" || file.why === "unknown";
}

/** Keeps the first few of each kind, so files that are gone never crowd out the ones that could not be copied. */
export function addToSample(sample: MissingFile[] | undefined, more: MissingFile[]): MissingFile[] {
	const all = [...(sample ?? []), ...more];
	const notFound = all.filter(wasNotFound).slice(0, SAMPLE_SIZE);
	return [...all.filter((file) => !wasNotFound(file)).slice(0, SAMPLE_SIZE), ...notFound];
}

/**
 * A new pass over the manifest parts, or null when every file is accounted for or the copy has tried enough. Files in
 * `stuck` wait for Retry or the next backup.
 */
export function nextAgain(run: BackupObjectsCopyRun, stuck: string[] = []): BackupObjectsAgain | null {
	const tries = run.again?.tries ?? 0;
	// `failed` counts those that are `kept` as well. A file in `stuck` is in one of the two.
	const open = run.failed + (run.unchecked ?? 0) > stuck.length || (!isExactCopy(run) && run.missing > 0);
	return open && tries < COPY_AGAIN_DELAYS_SECONDS.length ? startAgain(isExactCopy(run), tries + 1) : null;
}

export function startAgain(exact: boolean, tries: number): BackupObjectsAgain {
	return {
		tries,
		part: 1,
		...(exact ? {} : { recheck: true as const }),
		count: 0,
		size: 0,
		missing: 0,
		failed: 0,
		unreachable: 0,
		sample: [],
	};
}

/** Totals with the files of one more part; a copy that was found and is not usable counts as failed. */
function withPart(totals: Partial<CopyTotals>, part: BackupObjectsManifestPart): CopyTotals {
	const plus = (total: number | undefined, more: unknown[] | undefined) => (total ?? 0) + (more?.length ?? 0);
	const some = (name: "unchecked" | "changed" | "kept") => {
		const total = plus(totals[name], part[name]);
		return total ? { [name]: total } : {};
	};
	return {
		count: plus(totals.count, part.objects),
		size: (totals.size ?? 0) + part.objects.reduce((total, object) => total + object.size, 0),
		missing: plus(totals.missing, part.missing),
		failed: plus(plus(totals.failed, part.failed), part.kept),
		unreachable: plus(totals.unreachable, part.unreachable),
		...some("unchecked"),
		...some("changed"),
		...some("kept"),
	};
}

/** The pass after a part of which nothing is left to try. */
export function countAgainPart(again: BackupObjectsAgain, part: BackupObjectsManifestPart): BackupObjectsAgain {
	return {
		...again,
		...withPart(again, part),
		part: again.part + 1,
		looked: undefined,
		// A pass over a copy that is not exact has just looked for its missing files again.
		sample: addToSample(again.sample, missingFilesOf(part, true)),
	};
}

/** Every file the totals account for. */
export function filesOf({ count, missing, failed }: { count: number; missing: number; failed: number }): number {
	return count + missing + failed;
}

/**
 * Files the copy counted that a pass over all parts did not find. A pass only moves files from one count to another,
 * so with any of them the manifest is damaged.
 */
export function lostFiles(run: BackupObjectsCopyRun): number {
	return Math.max(0, filesOf(run) - filesOf(run.again!));
}

/**
 * The run once a pass has seen every part: its fresh totals replace the old ones. What the manifest no longer names
 * counts as failed, so the backup never ends up complete because its list got shorter.
 */
export function settleAgain(run: BackupObjectsCopyRun): BackupObjectsCopyRun {
	const { count, size, missing, unreachable, unchecked, changed, kept, sample, recheck, ...again } = run.again!;
	const failed = again.failed + lostFiles(run);
	const totals = { count, size, missing, failed, unreachable, unchecked, changed, kept, sample };
	return { ...run, ...totals, exactAt: recheck ? run.step : run.exactAt };
}

/** Lists the files of the database again, after the parts there are. */
export function startRebuild(run: BackupObjectsCopyRun): BackupObjectsCopyRun {
	const { count, size, missing, failed, unreachable = 0, unchecked, changed, kept, sample = [] } = run;
	return {
		...initialCopyRun(run.step),
		// What was refused lies in the folder still, whatever the list says.
		refused: run.refused,
		refusedFrom: run.refusedFrom,
		contested: run.contested,
		partNames: run.partNames,
		stuck: run.stuck,
		aloneUntil: run.aloneUntil,
		part: run.part,
		rebuild: {
			parts: run.part - 1,
			part: 1,
			exact: isExactCopy(run),
			tries: run.again?.tries ?? 0,
			before: { count, size, missing, failed, unreachable, unchecked, changed, kept, sample },
		},
	};
}

/** The run with the files of one more part in its totals. */
export function addPart(
	run: BackupObjectsCopyRun,
	part: BackupObjectsManifestPart,
	exact = true,
): BackupObjectsCopyRun {
	return {
		...run,
		...withPart(run, part),
		sample: addToSample(run.sample, missingFilesOf(part, exact)),
	};
}

/**
 * What becomes of a copy that cannot write its list, however often it waited. Until every file was looked at once it
 * has failed; after that the backup stays as it was, and Retry goes on.
 */
export function giveUpCopy(run: BackupObjectsCopyRun): { next: BackupObjectsCopyRun; failed: boolean } {
	const next = { ...moveCopyRun(run, run.step + 1), again: undefined };
	return { next, failed: !run.again && !run.rebuild };
}

/** Refused copies one backup remembers by name; its row holds them. */
const MAX_REFUSED = 200;

export function refuseCopy(refused: RefusedCopies | undefined, key: string): RefusedCopies {
	if (refused === true || refused?.includes(key)) return refused;
	return refused && refused.length >= MAX_REFUSED ? true : [...(refused ?? []), key];
}

/** Once a later copy was accepted, which replaced the refused one. */
export function acceptCopy(refused: RefusedCopies | undefined, key: string): RefusedCopies | undefined {
	if (refused === true || !refused?.includes(key)) return refused;
	const left = refused.filter((other) => other !== key);
	return left.length ? left : undefined;
}

/**
 * Names a refused copy together with the original it was made from. As long as both are still these, the copy is the
 * bad one of the two. Null for an original without an ETag, which could be another one by now.
 */
export function refusalOf(original: { etag: string; size: number }, copyEtag: string): string | null {
	return original.etag && copyEtag ? `${original.size} ${original.etag} ${copyEtag}` : null;
}

/** `refusedFrom` with what is known of `key` now: nothing, once it was accepted or refused for another reason. */
export function noteRefusal(
	refusedFrom: Record<string, string> | undefined,
	key: string,
	refusal: string | null,
): Record<string, string> | undefined {
	const { [key]: _old, ...others } = refusedFrom ?? {};
	const noted = refusal && Object.keys(others).length < MAX_REFUSED ? { ...others, [key]: refusal } : others;
	return Object.keys(noted).length ? noted : undefined;
}

/** Whether what lies in the backup's folder for `key` may not be used; `listed` when a part names it as copied. */
export function isRefusedCopy(refused: RefusedCopies | undefined, key: string, listed: boolean): boolean {
	return refused === true ? !listed : !!refused?.includes(key);
}

/** What the copy knows about its missing files, also while or after a restore used the cursor. */
export function copyMark(run: BackupObjectsRun | null): BackupObjectsMark {
	if (run?.run !== "copy")
		return { ...run?.copy, unreachable: run?.copy?.unreachable ?? 0, sample: run?.copy?.sample ?? [] };
	return copyRunMark(run);
}

function copyRunMark(run: BackupObjectsCopyRun): BackupObjectsMark {
	const { rebuild, refused, refusedFrom, recovered, search, searchUnfinished, partNames } = run;
	const { unreachable = 0, unchecked, changed, kept, sample = [] } = rebuild?.before ?? run;
	const exact = isExactCopy(run) && (rebuild?.exact ?? true);
	return {
		...(exact ? { exact } : {}),
		...(rebuild ? { unsettled: true as const } : {}),
		unreachable,
		sample,
		refused,
		...{ refusedFrom, unchecked, changed, kept, recovered, searchUnfinished, partNames },
		contested: contestedBy(run),
		...(searchUnfinished && search ? { search } : {}),
	};
}

/** The search for copies that no list names stopped before its end, and says so. */
export function endSearch(run: BackupObjectsCopyRun): BackupObjectsCopyRun {
	return { ...run, searchUnfinished: true };
}

/** A damaged list was not made again to its end, so there may be copies that nothing names, whatever the totals say. */
export function isListUnfinished({ unsettled, searchUnfinished }: BackupObjectsMark): boolean {
	return !!(unsettled || searchUnfinished);
}

/**
 * The copy looked at every file and only waits, or tries again, for those it could not copy, or makes its list again, or
 * searches its folder.
 * It can be stopped at any time: the backup is what it was, or more.
 */
export function isTryingAgain(backup: { objectsStatus: string | null; objectsCursor: string | null }): boolean {
	const run = backup.objectsStatus === "copying" ? parseObjectsRun(backup.objectsCursor) : null;
	return run?.run === "copy" && !!(run.again || run.rebuild || (run.search && !run.searchUnfinished));
}

/**
 * Whether a backup holds what it was asked to hold. Files that are really gone do not make it incomplete: no later
 * backup can hold them either, so one lost file would make every backup from then on incomplete. A copy that is not
 * `exact` may have written files down as missing that were only out of reach, so with such files it is `unknown`;
 * without any it is complete whoever made it. So is one with copies nobody could compare with their original yet, and one
 * whose damaged list is not whole again.
 */
export function backupCompleteness(backup: {
	status: string;
	objectsStatus: string | null;
	objectsMissing: number | null;
	objectsFailed: number | null;
	objectsCursor: string | null;
}): BackupCompleteness {
	if (backup.status !== "completed") return "unfinished";
	if (!backup.objectsStatus) return "complete";
	if (backup.objectsStatus === "failed") return "incomplete";
	if (backup.objectsStatus !== "completed" && backup.objectsStatus !== "restoring")
		return isTryingAgain(backup) ? "incomplete" : "unfinished";
	if (backup.objectsFailed) return "incomplete";
	const mark = copyMark(parseObjectsRun(backup.objectsCursor));
	const { exact, unchecked } = mark;
	return unchecked || isListUnfinished(mark) || (backup.objectsMissing && !exact) ? "unknown" : "complete";
}

export function restoreResult(
	run: BackupObjectsRestoreRun,
	now: Date,
	interrupted = false,
): BackupObjectsRestoreResult {
	return {
		restored: run.restored,
		present: run.present,
		failed: run.failed,
		...(run.unchecked ? { unchecked: run.unchecked } : {}),
		...(run.wrongSize ? { wrongSize: run.wrongSize } : {}),
		unreachable: run.unreachable ?? 0,
		absent: run.absent ?? 0,
		sample: run.sample ?? [],
		finishedAt: now.toISOString(),
		...(interrupted ? { interrupted } : {}),
	};
}

/** Whether a part names any file. One that names none is not written. */
export function namesFiles({ objects, missing, failed, kept = [] }: BackupObjectsManifestPart): boolean {
	return objects.length + missing.length + failed.length + kept.length > 0;
}

/**
 * The run after a batch: past its last row, on to the next source when this one ran out, with the totals added and
 * the next step. `done` is set when every source is finished. A batch that handled nothing writes no manifest part,
 * so the part number only moves with one.
 */
export function advanceCopyRun(
	run: BackupObjectsCopyRun,
	batch: { lastId: string | null; exhausted: boolean; part: BackupObjectsManifestPart },
): { next: BackupObjectsCopyRun; done: boolean } {
	const totals = moveCopyRun(addPart(run, batch.part, isExactCopy(run)), run.step + 1);
	if (namesFiles(batch.part)) totals.part += 1;
	if (!batch.exhausted) return { next: { ...totals, after: batch.lastId ?? run.after }, done: false };
	const source = BACKUP_OBJECT_SOURCES[BACKUP_OBJECT_SOURCES.indexOf(run.source) + 1];
	return source ? { next: { ...totals, source, after: null }, done: false } : { next: totals, done: true };
}

export function parseObjectsRun(value: string | null): BackupObjectsRun | null {
	if (!value) return null;
	try {
		const run = JSON.parse(value) as Partial<BackupObjectsRun>;
		return (run.run === "copy" || run.run === "restore") && typeof run.step === "number"
			? (run as BackupObjectsRun)
			: null;
	} catch {
		return null;
	}
}

/** Until when a step is held: its lease counts from the last sign of life of the delivery that has it. */
export function heldUntil(run: BackupObjectsRun, updatedAt: Date | null): number {
	if (!run.leaseUntil) return 0;
	return updatedAt ? Math.max(run.leaseUntil, updatedAt.getTime() + OBJECTS_LEASE_MS) : run.leaseUntil;
}

/**
 * What a delivery of `step` may do: run it, wait for the delivery holding it, or drop it because the step is done
 * (or the run was replaced by a retry or a restore).
 */
export function objectsStepAction(
	run: BackupObjectsRun | null,
	expected: BackupObjectsRun["run"],
	step: number,
	now: number,
	updatedAt: Date | null = null,
): "run" | "leased" | "done" {
	if (!run || run.run !== expected || run.step !== step) return "done";
	return heldUntil(run, updatedAt) > now ? "leased" : "run";
}

/**
 * Sample-based, so it never reads every message body: the latest messages stand for the rest. The raw messages carry
 * their attachments' files encoded (`rawAttachmentBytes`, 'raw' rows included); `attachments` and `attachmentBytes`
 * are the objects of their own that rows name, once per key.
 */
export function estimateBackupObjectBytes(input: {
	messages: number;
	sample: { size: number; bodyBytes: number; offloaded: number; offloadedBytes: number };
	attachments: number;
	attachmentBytes: number;
	rawAttachmentBytes: number;
}): { objects: number; bytes: number } {
	const { sample } = input;
	const scale = sample.size ? input.messages / sample.size : 0;
	const offloaded = Math.round(sample.offloaded * scale);
	const raw = input.messages * HEADER_BYTES + sample.bodyBytes * scale + input.rawAttachmentBytes * BASE64_OVERHEAD;
	return {
		objects: input.messages + input.attachments + offloaded,
		bytes: Math.round(raw + input.attachmentBytes + sample.offloadedBytes * scale),
	};
}

/**
 * How many full copies of the mail files the schedule keeps at once: every full backup holds its own copy, nothing
 * is shared between backups. Null when backups are kept until deleted, so the space grows with every one.
 */
export function keptFullBackupCopies(settings: {
	enabled: boolean;
	scheduleType: string;
	retentionEnabled: boolean;
	retentionDays: number;
}): number | null {
	if (!settings.retentionEnabled) return null;
	if (!settings.enabled) return 1;
	const interval = settings.scheduleType === "weekly" ? 7 : settings.scheduleType === "monthly" ? 28 : 1;
	return Math.max(1, Math.ceil(settings.retentionDays / interval));
}

/**
 * Why a copy cannot go on with the database as it is, or null. The first walk lists the mail of the database the
 * backup was made of, so it cannot end in another one: what it lists there may be less, and look complete. Later
 * passes go by the list and need no database, and a list made again counts what it is short of (`mergeStep`).
 */
export function copyStopError(
	run: BackupObjectsCopyRun,
	startedAt: Date | null,
	{ state, replacedAt }: Pick<DatabaseState, "state" | "replacedAt">,
): string | null {
	const lists = !run.again || !!run.rebuild || !!run.search;
	if (state === "half") return lists ? HALF_DATABASE_ERROR : null;
	const walks = lists && !run.rebuild && !run.search && !run.searchUnfinished;
	// The start of a backup is kept in whole seconds. In the same second nobody can tell which came first, so it counts.
	const replaced = replacedAt !== null && !!startedAt && Math.floor(replacedAt / 1000) >= startedAt.getTime() / 1000;
	return walks && replaced ? REPLACED_DATABASE_ERROR : null;
}

/** A copy or restore of the backup's mail objects is still running. */
export function isObjectsRunActive(backup: { objectsStatus: string | null }): boolean {
	return backup.objectsStatus === "copying" || backup.objectsStatus === "restoring";
}

/** True when an object copy or restore stopped reporting progress, judged like an interrupted export. */
export function isStaleObjectsRun(
	backup: { objectsStatus: string | null; objectsUpdatedAt: Date | null },
	now: Date,
): boolean {
	if (backup.objectsStatus !== "copying" && backup.objectsStatus !== "restoring") return false;
	if (!backup.objectsUpdatedAt) return true;
	return now.getTime() - backup.objectsUpdatedAt.getTime() > STALE_OBJECTS_AFTER_MS;
}

/**
 * A key a restore may write: a relative path of a mail file with no empty, `.` or `..` segment, so a damaged or
 * edited manifest can never reach a backup, a Drive file or branding. `report..pdf` is a fine file name.
 */
export function isRestorableKey(key: unknown): key is string {
	if (typeof key !== "string" || !key || key.startsWith("/")) return false;
	if (key.split("/").some((segment) => !segment || segment === "." || segment === "..")) return false;
	return isMailObjectKey(key);
}

/** The lists of a part that are only there when they name a file. An older release leaves out the last three. */
const PART_MARKS = ["unreachable", "unchecked", "changed", "kept"] as const;

/** The part with only the files `keep` says yes to. */
export function filterPart(part: BackupObjectsManifestPart, keep: (key: string) => boolean): BackupObjectsManifestPart {
	const kept: BackupObjectsManifestPart = {
		objects: part.objects.filter((object) => keep(object.key)),
		missing: part.missing.filter(keep),
		failed: part.failed.filter(keep),
	};
	for (const name of PART_MARKS) if (part[name]?.some(keep)) kept[name] = part[name].filter(keep);
	return kept;
}

export function joinParts(one: BackupObjectsManifestPart, other: BackupObjectsManifestPart): BackupObjectsManifestPart {
	const joined: BackupObjectsManifestPart = {
		objects: [...one.objects, ...other.objects],
		missing: [...one.missing, ...other.missing],
		failed: [...one.failed, ...other.failed],
	};
	for (const name of PART_MARKS) {
		const both = [...(one[name] ?? []), ...(other[name] ?? [])];
		if (both.length) joined[name] = both;
	}
	return joined;
}

/**
 * A manifest part as read back. Entries that are not a mail object key do not fail the part: they come apart, as they
 * were, so they can be counted and are still there when the part is written again. A key listed twice counts once.
 */
export function parseBackupObjectsManifestPart(value: unknown): BackupObjectsManifestPart & { unread: unknown[] } {
	const part = value as Partial<Record<keyof BackupObjectsManifestPart, unknown>> | null;
	if (!part || !Array.isArray(part.objects)) throw new Error("The mail file manifest is damaged");
	const seen = new Set<string>();
	const objects: BackupObjectsManifestPart["objects"] = [];
	const unread: unknown[] = [];
	for (const item of part.objects as { key?: unknown; size?: unknown }[]) {
		if (!item || !isRestorableKey(item.key) || typeof item.size !== "number") unread.push(item);
		else if (!seen.has(item.key)) {
			seen.add(item.key);
			objects.push({ key: item.key, size: item.size });
		}
	}
	const keys = (list: unknown) =>
		Array.isArray(list) ? list.filter((key): key is string => typeof key === "string") : [];
	const read: BackupObjectsManifestPart & { unread: unknown[] } = {
		objects,
		missing: keys(part.missing),
		failed: keys(part.failed),
		unread,
	};
	for (const name of PART_MARKS) {
		const marked = keys(part[name]);
		if (marked.length) read[name] = marked;
	}
	return read;
}

const KINDS = new Set(["backup.objects.copy", "backup.objects.restore", "backup.objects.delete"]);

export function isBackupObjectsMessage(payload: unknown): payload is BackupObjectsMessage {
	if (typeof payload !== "object" || payload === null) return false;
	const message = payload as { kind?: unknown; backupId?: unknown; prefix?: unknown; step?: unknown };
	if (typeof message.kind !== "string" || !KINDS.has(message.kind)) return false;
	if (message.kind === "backup.objects.delete")
		return typeof message.prefix === "string" && backupIdOfFolder(message.prefix) !== null;
	return typeof message.backupId === "string" && Number.isInteger(message.step);
}
