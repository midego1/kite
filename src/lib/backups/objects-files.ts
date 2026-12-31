import { createLogger } from "@/lib/logger.mjs";
import { getStorage } from "@/lib/storage";
import { foundOrGone, StorageOutOfReachError } from "@/lib/storage/out-of-reach";
import { withinTime } from "@/lib/storage/time-limit-utils";
import type { ObjectStore, Storage } from "@/lib/storage/types";
import { forBackup, isProven, isProvenByHead, judgeCopy, type FoundObject } from "./objects-check";
import type { BackupObjectsManifestPart, PartNames, RefusedCopies } from "./objects-types";
import {
	acceptCopy,
	atOnce,
	backupObjectCopyKey,
	backupTestKey,
	isRefusedCopy,
	noteRefusal,
	OBJECTS_BATCH_BYTES,
	refusalOf,
	refuseCopy,
} from "./objects-utils";
import { copyVerified, findObject, RefusedCopyError, type HeldCopy } from "./objects-store";
import { ANSWER_WITHIN_MS, giveUpFile, tryFile, type Tried } from "./objects-stuck";
import { mayBegin } from "./objects-watch";

/** Copying mail files into a backup's folder, one by one, and what becomes of a copy that is already there. */

const log = createLogger("backups");

/** What a step finds out about copies as it goes on. It is kept also when the step itself fails. */
export type Ledger = {
	refused?: RefusedCopies;
	refusedFrom?: Record<string, string>;
	/** While a list is made again: `BackupObjectsCopyRun["oddSizes"]`. */
	oddSizes?: Record<string, number | null>;
	/** The parts this step wrote under another name than their own, next to those from before. */
	partNames?: PartNames;
	/** Files that are not touched any more in this run (`tryFile`). */
	stuck?: string[];
};

/** More copies of another size than this are left as they are, not checked. */
const MAX_ODD_SIZES = 100;

/**
 * A file the backup holds: `unchecked` when nothing shows that its content is right, `refused` when it was refused
 * besides, so that it does not count, `changed` as in `Verdict`.
 */
type Held = { size: number; unchecked?: boolean; refused?: boolean; changed?: boolean };

/**
 * What the look at an earlier copy leads to: it counts, or (null) the file is copied again, which writes over it. That
 * happens only to a copy that is certain to be the bad one: it may be the last good one there is of this mail.
 */
async function settleExisting(
	source: FoundObject,
	key: string,
	copy: FoundObject,
	copyKey: string,
	ledger: Ledger,
	recorded: number | undefined,
): Promise<Held | null> {
	const { oddSizes } = ledger;
	const refusal = refusalOf(source.head, copy.head.etag);
	const verdict = await judgeCopy(source, key, copy, copyKey, {
		recorded: oddSizes?.[key] ?? recorded,
		refused: !!refusal && ledger.refusedFrom?.[key] === refusal,
	});
	if (verdict === "same" || verdict === "changed") return { size: copy.head.size, changed: verdict === "changed" };
	if (verdict === "bad") {
		// Remembered first: when copying it again fails, what lies there must not count.
		ledger.refused = refuseCopy(ledger.refused, key);
		return null;
	}
	if (copy.head.size !== source.head.size && oddSizes && Object.keys(oddSizes).length < MAX_ODD_SIZES)
		oddSizes[key] ??= null;
	if (!isRefusedCopy(ledger.refused, key, false)) return { size: copy.head.size, unchecked: true };
	throw new Error("Nothing shows whether the refused copy in the backup or its original is right");
}

async function copyFrom(
	source: FoundObject,
	key: string,
	target: ObjectStore,
	copyKey: string,
	ledger: Ledger,
	recorded: number | undefined,
): Promise<Held | null> {
	const head = await target.bucket.head(copyKey);
	const settled = head && (await settleExisting(source, key, { store: target, head }, copyKey, ledger, recorded));
	if (settled) return settled;
	const copied = await copyVerified({ ...source, head: forBackup(source.head) }, target, key, copyKey);
	return copied && { size: copied.size };
}

/**
 * Copies one file into the backup, or answers null when it is really gone. Throws when it could not be read or written,
 * `StorageOutOfReachError` when a store it may be in is out of reach. What an earlier try copied counts when the file
 * itself is gone or cannot be looked at: as good only when its checksum shows it, else as `unchecked`, or as `refused`.
 */
async function copyFile(
	env: CloudflareEnv,
	prefix: string,
	key: string,
	ledger: Ledger,
	recorded: number | undefined,
): Promise<Held | null> {
	const copyKey = backupObjectCopyKey(prefix, key);
	const accepted = (held: Held | null) => {
		if (held && !held.unchecked) {
			ledger.refused = acceptCopy(ledger.refused, key);
			ledger.refusedFrom = noteRefusal(ledger.refusedFrom, key, null);
		}
		return held;
	};
	const held = async (): Promise<Held | null> => {
		const copy = await foundOrGone(env, copyKey, () => findObject(env, copyKey));
		if (!copy) return null;
		const { size } = copy.head;
		if (await isProven(copy, copyKey)) return { size };
		return { size, unchecked: true, refused: isRefusedCopy(ledger.refused, key, false) };
	};
	let seen = null as FoundObject | null;
	const copy = async () => {
		const source = await findObject(env, key);
		if (!source) return null;
		seen = source;
		return copyFrom(source, key, (await getStorage(env)).storeForKey(copyKey), copyKey, ledger, recorded);
	};
	try {
		return accepted((await foundOrGone(env, key, copy)) ?? (await held()));
	} catch (error) {
		if (error instanceof RefusedCopyError && !error.removed) {
			ledger.refused = refuseCopy(ledger.refused, key);
			const refusal = seen && error.differs ? refusalOf(seen.head, error.differs) : null;
			ledger.refusedFrom = noteRefusal(ledger.refusedFrom, key, refusal);
		}
		const left = seen ? null : await held().catch(() => null);
		if (!left || left.refused) throw error;
		return accepted(left);
	}
}

/** Adds what became of one file to the part. `found` for a copy that no list names, which counts only when checked. */
function record(part: Required<BackupObjectsManifestPart>, key: string, held: Held | null, found: boolean): void {
	// A refused copy whose original is gone is all there is left of the file, so it is not said to be gone.
	if (held?.refused || (found && (!held || held.unchecked))) part.kept.push(key);
	else if (!held) part.missing.push(key);
	else {
		part.objects.push({ key, size: held.size });
		if (held.unchecked) part.unchecked.push(key);
		if (held.changed) part.changed.push(key);
	}
}

type HeldLedger = HeldCopy & { ledger: Ledger };

/**
 * What an earlier try left of a file that is to be given up, by its head alone: null when there is no copy, or one that
 * does not count. It is `unchecked` unless the stores' checksums show that it is right. One of another size than the
 * original counts only when it matches its own note: the original changed since (`changed`, as in `Verdict`).
 */
async function finishedCopy(
	env: CloudflareEnv,
	{ prefix, ledger }: HeldLedger,
	key: string,
	recorded: number | undefined,
): Promise<Held | null> {
	const copyKey = backupObjectCopyKey(prefix, key);
	if (isRefusedCopy(ledger.refused, key, false)) return null;
	const { bucket } = (await getStorage(env)).storeForKey(copyKey);
	const copy = await withinTime(ANSWER_WITHIN_MS, () => bucket.head(copyKey));
	if (!copy) return null;
	const original = await withinTime(ANSWER_WITHIN_MS, () => findObject(env, key)).catch(() => null);
	const size = original?.head.size ?? recorded;
	const isOther = size !== undefined && size !== copy.size;
	if (isOther) return isProvenByHead(copy, null) ? { size: copy.size, changed: !!original } : null;
	return { size: copy.size, unchecked: !isProvenByHead(copy, original?.head ?? null) };
}

type Doing = { copy: () => Promise<void>; finished: () => Promise<boolean> };

/** Does one file, unless it was given up in this run or has to be now, because it stops every worker (`tryFile`). */
async function doFile(env: CloudflareEnv, held: HeldLedger, key: string, doing: Doing): Promise<Tried> {
	const { prefix, ledger } = held;
	if (ledger.stuck?.includes(key)) return "givenUp";
	const copyKey = backupObjectCopyKey(prefix, key);
	const from = { key, folder: key.slice(0, key.indexOf("/") + 1) };
	const store = (storage: Storage) => storage.storeForKey(copyKey);
	const to = { key: copyKey, testKey: backupTestKey(prefix), store };
	return tryFile(env, held, { key, from, to, finished: doing.finished }, doing.copy);
}

/** Leaves out the kinds that name no file and that older releases do not know. */
function compact({ unchecked, changed, kept, ...always }: Required<BackupObjectsManifestPart>) {
	return {
		...always,
		...(unchecked.length ? { unchecked } : {}),
		...(changed.length ? { changed } : {}),
		...(kept.length ? { kept } : {}),
	} as BackupObjectsManifestPart;
}

/**
 * Copies one batch. A copy that is already there and has the bytes of its original is not made again, a key named
 * twice is copied once, and an object that cannot be read, reached or written is recorded as failed while the rest of
 * the batch goes on. So is one that is given up because it stops every worker. `rest` are the keys left when the batch
 * reached its size, took long, or did the files the step may (`atOnce`). `found` are files of which only a copy is known, that no
 * list names: one that cannot be shown to be right is recorded as `kept`. `sizes` are those the list gives files it
 * already names.
 */
export async function copyBatch(
	env: CloudflareEnv,
	held: HeldLedger,
	items: { id: string; key: string }[],
	{ found = new Set(), sizes }: { found?: ReadonlySet<string>; sizes?: ReadonlyMap<string, number> } = {},
) {
	const { prefix, ledger } = held;
	const part = {
		objects: [],
		missing: [],
		failed: [],
		unreachable: [],
		unchecked: [],
		changed: [],
		kept: [],
	} as Required<BackupObjectsManifestPart>;
	const seen = new Set<string>();
	let bytes = 0;
	let handled = 0;
	for (const { key } of items.slice(0, atOnce(held.run, items.length))) {
		if (bytes >= OBJECTS_BATCH_BYTES || !mayBegin(handled)) break;
		handled++;
		if (seen.has(key)) continue;
		seen.add(key);
		const lost = found.has(key) ? part.kept : part.failed;
		const copy = async () => {
			try {
				const copied = await copyFile(env, prefix, key, ledger, sizes?.get(key));
				record(part, key, copied, found.has(key));
				bytes += copied?.size ?? 0;
			} catch (error) {
				lost.push(key);
				if (!(error instanceof StorageOutOfReachError)) log.warn("backup.object_copy_failed", { prefix, error });
				else if (!found.has(key)) part.unreachable.push(key);
			}
		};
		const finished = async () => {
			const left = await finishedCopy(env, held, key, sizes?.get(key));
			if (left) record(part, key, left, found.has(key));
			return !!left;
		};
		const tried = await doFile(env, held, key, { copy, finished });
		if (tried === "givenUp") lost.push(key);
		// This run leaves it as it is now; the next one, or Retry, looks at it again.
		if (tried !== "done" && [...lost, ...part.unchecked].includes(key) && !ledger.stuck?.includes(key))
			ledger.stuck = giveUpFile(ledger.stuck, key);
	}
	if (part.unreachable.length) log.warn("backup.objects_unreachable", { prefix, count: part.unreachable.length });
	return {
		part: compact(part),
		handled: seen,
		lastId: items[handled - 1]?.id ?? null,
		rest: items.slice(handled).map((item) => item.key),
	};
}
