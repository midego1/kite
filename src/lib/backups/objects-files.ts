import { createLogger } from "@/lib/logger.mjs";
import { getStorage } from "@/lib/storage";
import { foundOrGone, StorageOutOfReachError } from "@/lib/storage/out-of-reach";
import type { ObjectStore } from "@/lib/storage/types";
import { contentMd5, forBackup, isProven, judgeCopy, type FoundObject } from "./objects-check";
import type { BackupObjectsManifestPart, RefusedCopies } from "./objects-types";
import {
	acceptCopy,
	backupObjectCopyKey,
	isRefusedCopy,
	noteRefusal,
	OBJECTS_BATCH_BYTES,
	refusalOf,
	refuseCopy,
} from "./objects-utils";
import { copyVerified, findObject, RefusedCopyError } from "./objects-store";

/** Copying mail files into a backup's folder, one by one, and what becomes of a copy that is already there. */

const log = createLogger("backups");

/** What a step finds out about copies as it goes on. It is kept also when the step itself fails. */
export type Ledger = {
	refused?: RefusedCopies;
	refusedFrom?: Record<string, string>;
	/** While a list is made again: `BackupObjectsCopyRun["oddSizes"]`. */
	oddSizes?: Record<string, number | null>;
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
	firstCopy: boolean,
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
	if (firstCopy && verdict === "unknown") {
		// The folder was empty before this copy: a copy that differs from its original was written by this run.
		ledger.refused = refuseCopy(ledger.refused, key);
		ledger.refusedFrom = noteRefusal(ledger.refusedFrom, key, refusal);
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
	firstCopy: boolean,
): Promise<Held | null> {
	const head = await target.bucket.head(copyKey);
	const settled =
		head && (await settleExisting(source, key, { store: target, head }, copyKey, ledger, recorded, firstCopy));
	if (settled) return settled;
	const expectedMd5 = contentMd5(source.head) ?? undefined;
	const size = await copyVerified({ ...source, head: forBackup(source.head) }, target, key, copyKey, { expectedMd5 });
	return size === null ? null : { size };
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
	firstCopy: boolean,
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
		return copyFrom(source, key, (await getStorage(env)).storeForKey(copyKey), copyKey, ledger, recorded, firstCopy);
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

/**
 * Copies one batch. A copy that is already there and has the bytes of its original is not made again, a key named
 * twice is copied once, and an object that cannot be read, reached or written is recorded as failed while the rest of
 * the batch goes on. `rest` are the keys left when the batch reached its size. `found` are files of which only a copy
 * is known, that no list names: one that cannot be shown to be right is recorded as `kept`. `sizes` are those the list
 * gives files it already names.
 */
export async function copyBatch(
	env: CloudflareEnv,
	prefix: string,
	items: { id: string; key: string }[],
	ledger: Ledger,
	{
		found = new Set(),
		sizes,
		firstCopy = false,
	}: { found?: ReadonlySet<string>; sizes?: ReadonlyMap<string, number>; firstCopy?: boolean } = {},
) {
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
	for (const { key } of items) {
		if (bytes >= OBJECTS_BATCH_BYTES) break;
		handled++;
		if (seen.has(key)) continue;
		seen.add(key);
		try {
			const held = await copyFile(env, prefix, key, ledger, sizes?.get(key), firstCopy);
			record(part, key, held, found.has(key));
			bytes += held?.size ?? 0;
		} catch (error) {
			if (found.has(key)) part.kept.push(key);
			else part.failed.push(key);
			if (!(error instanceof StorageOutOfReachError)) log.warn("backup.object_copy_failed", { prefix, error });
			else if (!found.has(key)) part.unreachable.push(key);
		}
	}
	if (part.unreachable.length) log.warn("backup.objects_unreachable", { prefix, count: part.unreachable.length });
	const { unchecked, changed, kept, ...always } = part;
	return {
		part: {
			...always,
			...(unchecked.length ? { unchecked } : {}),
			...(changed.length ? { changed } : {}),
			...(kept.length ? { kept } : {}),
		} as BackupObjectsManifestPart,
		handled: seen,
		lastId: items[handled - 1]?.id ?? null,
		rest: items.slice(handled).map((item) => item.key),
	};
}
