import { createLogger } from "@/lib/logger.mjs";
import { getStorage } from "@/lib/storage";
import { testStorage } from "@/lib/storage/health";
import { objectClassOf } from "@/lib/storage/object-classes-utils";
import { StorageOutOfReachError } from "@/lib/storage/out-of-reach";
import { withinTime } from "@/lib/storage/time-limit-utils";
import type { ObjectStore, Storage } from "@/lib/storage/types";
import type { BackupObjectsRun } from "./objects-types";
import { isAlone, MAX_FILE_TRIES, MAX_STUCK_FILES } from "./objects-utils";
import { changed, ClaimLostError, findObject, seconds } from "./objects-store";

/** Which one file it is that stops every worker, and whether it is that file or its storage. */

const log = createLogger("backups");

/** This run gave up so many files that they cannot be what is wrong. */
export class TooManyStuckError extends Error {}

/** How long a storage gets for each of the questions below. */
const ANSWER_WITHIN_MS = 15_000;
/** Other files of the same folder that are looked at, out of this many listed. */
const OTHERS = 5;
const LISTED = 100;

/** `key` is the mail file, `from.key` what is read for it, in a `folder` with others of its kind. */
type Work = { key: string; from: { key: string; folder: string }; to: (storage: Storage) => ObjectStore };

/**
 * Whether the store hands over another file than `key`: a few of them, spread over the folder, since the ones beside a
 * bad file may be bad too. A store that has no other file has answered by saying so.
 */
async function givesOthers(store: ObjectStore, { key, folder }: Work["from"]): Promise<boolean> {
	const page = await withinTime(ANSWER_WITHIN_MS, async () => store.bucket.list?.({ prefix: folder, limit: LISTED }));
	const others = (page?.objects ?? []).filter((object) => object.key !== key && object.size > 0);
	if (!others.length) return true;
	const step = Math.max(1, (others.length - 1) / (OTHERS - 1));
	const picked = new Set(Array.from({ length: OTHERS }, (_, index) => others[Math.round(index * step)]?.key));
	const read = async (other: string) => {
		const object = await store.bucket.get(other, { range: { offset: 0, length: 1 } });
		if (!object || !("arrayBuffer" in object)) throw new Error("The file is not there");
		await object.arrayBuffer();
	};
	const keys = [...picked].filter((other) => other !== undefined);
	return withinTime(ANSWER_WITHIN_MS, () => Promise.any(keys.map(read))).then(() => true);
}

/** The stores the file is read from: the one that has it, or, when that cannot be told, every one it may be in. */
async function storesOf(env: CloudflareEnv, storage: Storage, key: string): Promise<ObjectStore[]> {
	const found = await withinTime(ANSWER_WITHIN_MS, () => findObject(env, key)).catch(() => null);
	return found ? [found.store] : storage.readChain(objectClassOf(key));
}

/** Whether the storages on both sides do for other files what they are asked to do for this one. */
async function storagesWork(env: CloudflareEnv, { from, to }: Work): Promise<boolean> {
	try {
		const storage = await getStorage(env);
		const stores = await storesOf(env, storage, from.key);
		const answers = await Promise.all([
			...stores.map((store) => givesOthers(store, from)),
			withinTime(ANSWER_WITHIN_MS, () => testStorage(to(storage).bucket)),
		]);
		return answers.every(Boolean);
	} catch (error) {
		log.warn("backup.storage_not_working", { error });
		return false;
	}
}

async function noteTrying(env: CloudflareEnv, backupId: string, run: BackupObjectsRun, trying: typeof run.trying) {
	const noted = await changed(
		env,
		"UPDATE backups SET objects_cursor = ?, objects_updated_at = ? WHERE id = ? AND objects_status = ? AND objects_cursor = ?",
		JSON.stringify({ ...run, trying }),
		seconds(Date.now()),
		backupId,
		run.run === "copy" ? "copying" : "restoring",
		JSON.stringify(run),
	);
	if (!noted) throw new ClaimLostError("Another delivery took the step over");
	// The step is saved over the row as it is now.
	run.trying = trying;
}

/**
 * Does one file; false when it has to be given up instead. In a step that does one file at a time the row says which
 * one, from before the file is touched until it is done, so whoever takes the step over knows at which file the last one
 * stopped. That counts against the file only when the storages work for others at that moment. When they do not, it
 * throws `StorageOutOfReachError`: the step waits, and the file has all its tries again. So a file is given up only when
 * it was begun alone `MAX_FILE_TRIES` times in a row, no try ended within its lease, and the storages worked after every
 * one of them. A step that does many files at once writes and asks nothing.
 */
export async function tryFile(
	env: CloudflareEnv,
	{ backupId, run }: { backupId: string; run: BackupObjectsRun },
	work: Work,
	doIt: () => Promise<void>,
): Promise<boolean> {
	if (!isAlone(run)) {
		await doIt();
		return true;
	}
	const { key } = work;
	const times = run.trying?.step === run.step && run.trying.key === key ? run.trying.times : 0;
	if (times && !(await storagesWork(env, work))) throw new StorageOutOfReachError();
	if (times >= MAX_FILE_TRIES) {
		if ((run.stuck?.length ?? 0) >= MAX_STUCK_FILES) throw new TooManyStuckError("Too many files stopped every worker");
		log.warn("backup.object_given_up", { backupId, run: run.run, step: run.step });
		return false;
	}
	await noteTrying(env, backupId, run, { key, step: run.step, times: times + 1 });
	await doIt();
	await noteTrying(env, backupId, run, undefined);
	return true;
}

export function giveUpFile(stuck: string[] | undefined, key: string): string[] {
	return [...(stuck ?? []), key];
}
