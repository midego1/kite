import { objectClassOf } from "@/lib/storage/object-classes-utils";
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
	MissingFile,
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
/** Keys R2 deletes in one call. */
export const OBJECTS_DELETE_BATCH = 1000;
/** How long a delivery holds a step; a message that finds the step held is delivered again after it. */
export const OBJECTS_LEASE_MS = 10 * 60 * 1000;
/** Like an export, a copy or restore whose heartbeat is older than this was interrupted. */
const STALE_OBJECTS_AFTER_MS = 30 * 60 * 1000;
export const STALE_OBJECTS_ERROR = "Copying the mail files was interrupted before it finished";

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

/** Only a prefix this module made: never `backups/objects/` itself or anything outside one backup's folder. */
const PREFIX_PATTERN = /^backups\/objects\/\d{4}-\d{2}-\d{2}-bak_[A-Za-z0-9_-]+\/$/;

function isBackupObjectsPrefix(prefix: string): boolean {
	return PREFIX_PATTERN.test(prefix);
}

/** Where the copy of a mail object lives: under the backup's prefix, by its own key. */
export function backupObjectCopyKey(prefix: string, key: string): string {
	return `${prefix}files/${key}`;
}

export function backupObjectsManifestKey(prefix: string): string {
	return `${prefix}manifest.json`;
}

export function backupObjectsManifestPartKey(prefix: string, part: number): string {
	return `${prefix}manifest/${String(part).padStart(6, "0")}.json`;
}

export function initialCopyRun(step: number): BackupObjectsCopyRun {
	return {
		run: "copy",
		exact: true,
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

/** The files a manifest part says are not in the backup, with the reason; `exact` as in `BackupObjectsMark`. */
export function missingFilesOf(part: BackupObjectsManifestPart, exact: boolean): MissingFile[] {
	const unreachable = new Set(part.unreachable);
	return [
		...part.failed.map((key) => ({ key, why: unreachable.has(key) ? ("unreachable" as const) : ("failed" as const) })),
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

/** A new pass over the manifest parts, or null when every file is accounted for or the copy has tried enough. */
export function nextAgain(run: BackupObjectsCopyRun): BackupObjectsAgain | null {
	const tries = run.again?.tries ?? 0;
	const open = run.failed > 0 || (!run.exact && run.missing > 0);
	return open && tries < COPY_AGAIN_DELAYS_SECONDS.length ? startAgain(run, tries + 1) : null;
}

export function startAgain(run: BackupObjectsMark, tries: number): BackupObjectsAgain {
	return {
		tries,
		part: 1,
		...(run.exact ? {} : { recheck: true as const }),
		count: 0,
		size: 0,
		missing: 0,
		failed: 0,
		unreachable: 0,
		sample: [],
	};
}

/** The pass after a part of which nothing is left to try. */
export function countAgainPart(again: BackupObjectsAgain, part: BackupObjectsManifestPart): BackupObjectsAgain {
	return {
		...again,
		part: again.part + 1,
		count: again.count + part.objects.length,
		size: again.size + part.objects.reduce((total, object) => total + object.size, 0),
		missing: again.missing + part.missing.length,
		failed: again.failed + part.failed.length,
		unreachable: again.unreachable + (part.unreachable?.length ?? 0),
		// A pass over a copy that is not exact has just looked for its missing files again.
		sample: addToSample(again.sample, missingFilesOf(part, true)),
	};
}

/**
 * The run once a pass has seen every part: its fresh totals replace the old ones. A pass only moves files from one
 * count to another, so when it accounts for fewer than the copy did, the manifest is damaged; what it no longer names
 * counts as failed, and the backup never ends up complete because its list got shorter.
 */
export function settleAgain(run: BackupObjectsCopyRun): BackupObjectsCopyRun {
	const { count, size, missing, unreachable, sample, recheck, ...again } = run.again!;
	const lost = Math.max(0, run.count + run.missing + run.failed - (count + missing + again.failed));
	const failed = again.failed + lost;
	return { ...run, count, size, missing, failed, unreachable, sample, ...(recheck ? { exact: true as const } : {}) };
}

/** What the copy knows about its missing files, also while or after a restore used the cursor. */
export function copyMark(run: BackupObjectsRun | null): BackupObjectsMark {
	const { exact, unreachable, sample } = (run?.run === "restore" ? run.copy : run) ?? {};
	return { ...(exact ? { exact } : {}), unreachable: unreachable ?? 0, sample: sample ?? [] };
}

/** The copy looked at every file and only waits, or tries again, for those it could not copy. */
export function isTryingAgain(backup: { objectsStatus: string | null; objectsCursor: string | null }): boolean {
	const run = backup.objectsStatus === "copying" ? parseObjectsRun(backup.objectsCursor) : null;
	return run?.run === "copy" && !!run.again;
}

/**
 * Whether a backup holds what it was asked to hold. Files that are really gone do not make it incomplete: no later
 * backup can hold them either, so one lost file would make every backup from then on incomplete. A copy that is not
 * `exact` may have written files down as missing that were only out of reach, so with such files it is `unknown`;
 * without any it is complete whoever made it.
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
	return backup.objectsMissing && !copyMark(parseObjectsRun(backup.objectsCursor)).exact ? "unknown" : "complete";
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
		unreachable: run.unreachable ?? 0,
		absent: run.absent ?? 0,
		sample: run.sample ?? [],
		finishedAt: now.toISOString(),
		...(interrupted ? { interrupted } : {}),
	};
}

/**
 * The run after a batch: past its last row, on to the next source when this one ran out, with the totals added and
 * the next step. `done` is set when every source is finished. A batch that handled nothing writes no manifest part,
 * so the part number only moves with one.
 */
export function advanceCopyRun(
	run: BackupObjectsCopyRun,
	batch: { lastId: string | null; exhausted: boolean; bytes: number; part: BackupObjectsManifestPart },
): { next: BackupObjectsCopyRun; done: boolean } {
	const { objects, missing, failed, unreachable = [] } = batch.part;
	const wrotePart = objects.length + missing.length + failed.length > 0;
	const totals: BackupObjectsCopyRun = {
		...run,
		leaseUntil: undefined,
		step: run.step + 1,
		part: run.part + (wrotePart ? 1 : 0),
		count: run.count + objects.length,
		size: run.size + batch.bytes,
		missing: run.missing + missing.length,
		failed: run.failed + failed.length,
		unreachable: (run.unreachable ?? 0) + unreachable.length,
		sample: addToSample(run.sample, missingFilesOf(batch.part, !!run.exact)),
	};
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

/**
 * What a delivery of `step` may do: run it, wait for the delivery holding it, or drop it because the step is done
 * (or the run was replaced by a retry or a restore).
 */
export function objectsStepAction(
	run: BackupObjectsRun | null,
	expected: BackupObjectsRun["run"],
	step: number,
	now: number,
): "run" | "leased" | "done" {
	if (!run || run.run !== expected || run.step !== step) return "done";
	return run.leaseUntil && run.leaseUntil > now ? "leased" : "run";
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
 * A key a restore may write: a relative path in the Mail class with no empty, `.` or `..` segment, so a damaged or
 * edited manifest can never reach a backup, a Drive file or branding. `report..pdf` is a fine file name.
 */
function isMailObjectKey(key: unknown): key is string {
	if (typeof key !== "string" || !key || key.startsWith("/")) return false;
	if (key.split("/").some((segment) => !segment || segment === "." || segment === "..")) return false;
	return objectClassOf(key) === "mail";
}

/**
 * A manifest part as read back for a restore. Entries that are not a mail object key are skipped and counted rather
 * than failing the part, and a key listed twice is restored once.
 */
export function parseBackupObjectsManifestPart(value: unknown): BackupObjectsManifestPart & { skipped: number } {
	const part = value as { objects?: unknown; missing?: unknown; failed?: unknown; unreachable?: unknown } | null;
	if (!part || !Array.isArray(part.objects)) throw new Error("The mail file manifest is damaged");
	const seen = new Set<string>();
	const objects: BackupObjectsManifestPart["objects"] = [];
	let skipped = 0;
	for (const item of part.objects as { key?: unknown; size?: unknown }[]) {
		if (!item || !isMailObjectKey(item.key) || typeof item.size !== "number") skipped++;
		else if (!seen.has(item.key)) {
			seen.add(item.key);
			objects.push({ key: item.key, size: item.size });
		}
	}
	const keys = (list: unknown) =>
		Array.isArray(list) ? list.filter((key): key is string => typeof key === "string") : [];
	const unreachable = keys(part.unreachable);
	return {
		objects,
		missing: keys(part.missing),
		failed: keys(part.failed),
		...(unreachable.length ? { unreachable } : {}),
		skipped,
	};
}

const KINDS = new Set(["backup.objects.copy", "backup.objects.restore", "backup.objects.delete"]);

export function isBackupObjectsMessage(payload: unknown): payload is BackupObjectsMessage {
	if (typeof payload !== "object" || payload === null) return false;
	const message = payload as { kind?: unknown; backupId?: unknown; prefix?: unknown; step?: unknown };
	if (typeof message.kind !== "string" || !KINDS.has(message.kind)) return false;
	if (message.kind === "backup.objects.delete")
		return typeof message.prefix === "string" && isBackupObjectsPrefix(message.prefix);
	return typeof message.backupId === "string" && Number.isInteger(message.step);
}
