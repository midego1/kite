import { createLogger } from "@/lib/logger.mjs";
import { getStorage } from "@/lib/storage";
import { unusableTargets } from "@/lib/storage/config-utils";
import { StorageOutOfReachError } from "@/lib/storage/out-of-reach";
import type { KiteBucket } from "@/lib/storage/types";
import { copyBatch, type Ledger } from "./objects-files";
import { keyOf, namedInDatabase } from "./objects-rebuild";
import type { BackupObjectsCopyRun, BackupObjectsSearch } from "./objects-types";
import {
	addPart,
	AGAIN_PARTS_PER_MESSAGE,
	atOnce,
	backupObjectCopyKey,
	isRestorableKey,
	moveCopyRun,
	OBJECTS_BATCH_SIZE,
} from "./objects-utils";
import { putManifestPart, readManifestPart, type HeldCopy } from "./objects-store";

const log = createLogger("backups");

/** Copies one request lists, and requests one message makes. */
const LISTED_AT_ONCE = 500;
const LISTS_PER_MESSAGE = 5;
/** Files looked for in the parts at once: all parts are read for each such group, and the backup's row holds it. */
const KEYS_AT_ONCE = 500;

/** Empty pages in a row that say there is more; past that the folder counts as one that cannot be read. */
const MAX_EMPTY_PAGES = 20;

/** A store gave too many empty pages in a row; `cursor` is where the next try goes on. */
export class EmptyPagesError extends Error {
	search?: BackupObjectsSearch;

	constructor(readonly cursor: string) {
		super("The storage gave too many empty pages in a row");
	}
}

/** The next page that has files, or the last one. A store may answer an empty page before the end. */
export async function nextPage(bucket: KiteBucket, prefix: string, after?: string, cursor?: string) {
	let page = await bucket.list!({
		prefix,
		limit: LISTED_AT_ONCE,
		...(cursor ? { cursor } : { startAfter: after }),
	});
	for (let empty = 1; page.truncated && !page.objects.length; empty++) {
		if (!page.cursor) throw new StorageOutOfReachError();
		if (empty >= MAX_EMPTY_PAGES) throw new EmptyPagesError(page.cursor);
		page = await bucket.list!({ prefix, limit: LISTED_AT_ONCE, cursor: page.cursor });
	}
	return page;
}

/** Collects files that have a copy in the folder and are not named by the database. */
async function listStep(
	env: CloudflareEnv,
	run: BackupObjectsCopyRun,
	stores: string[],
	prefix: string,
): Promise<BackupObjectsSearch> {
	const storage = await getStorage(env);
	const search = run.search!;
	const most = atOnce(run, LISTS_PER_MESSAGE);
	const folder = backupObjectCopyKey(prefix, "");
	const keys = [...search.keys];
	const left = [...stores];
	let { after, cursor } = search;
	try {
		for (let lists = 0; left.length && keys.length < KEYS_AT_ONCE && lists < most; lists++) {
			const store = storage.store(left[0]!);
			if (!store?.bucket.list) throw new StorageOutOfReachError();
			const page = await nextPage(store.bucket, folder, after, cursor);
			cursor = undefined;
			const files = page.objects.map((object) => object.key.slice(folder.length)).filter(isRestorableKey);
			const named = files.length ? await namedInDatabase(env, files) : new Set<string>();
			for (const key of files) if (!named.has(key) && !keys.includes(key)) keys.push(key);
			after = page.truncated ? page.objects.at(-1)?.key : undefined;
			if (!after) left.shift();
		}
	} catch (error) {
		if (error instanceof EmptyPagesError) error.search = { ...search, stores: left, after, keys, cursor: undefined };
		throw error;
	}
	const ready = keys.length > 0 && (keys.length >= KEYS_AT_ONCE || !left.length);
	return { ...search, stores: left, after, keys, cursor: undefined, part: ready ? 1 : undefined };
}

/** Leaves out the files that a part names. A part that cannot be read stops the search: it might name them all. */
async function lookupStep(env: CloudflareEnv, run: BackupObjectsCopyRun, prefix: string): Promise<BackupObjectsSearch> {
	const search = run.search!;
	const parts = run.part - 1;
	const most = atOnce(run, AGAIN_PARTS_PER_MESSAGE);
	const keys = new Set(search.keys);
	let part = search.part!;
	for (let reads = 0; part <= parts && keys.size && reads < most; reads++, part++) {
		const read = await readManifestPart(env, prefix, part, run.partNames);
		const named = [...read.objects, ...read.unread].map(keyOf);
		for (const key of [...named, ...read.missing, ...read.failed, ...(read.kept ?? [])]) keys.delete(key as string);
	}
	return { ...search, keys: [...keys], part: keys.size ? part : undefined };
}

/** Checks some of the copies nothing names, and names them in a part of their own. */
async function settleStep(env: CloudflareEnv, held: HeldCopy & { ledger: Ledger }): Promise<BackupObjectsCopyRun> {
	const { run, prefix, ledger } = held;
	const search = run.search!;
	const batch = search.keys.slice(0, OBJECTS_BATCH_SIZE);
	const items = batch.map((key) => ({ id: key, key }));
	const { part, handled } = await copyBatch(env, prefix, items, ledger, {
		found: new Set(batch),
		most: atOnce(run, batch.length),
	});
	await putManifestPart(env, held, run.part, part);
	const keys = search.keys.filter((key) => !handled.has(key));
	const next = addPart(run, part);
	// These counted as failed while nothing named them; what cannot be used still does, now by name.
	const settled = Math.min(search.lost, handled.size);
	return {
		...next,
		part: run.part + 1,
		failed: next.failed - settled,
		recovered: (run.recovered ?? 0) + part.objects.length,
		search: { ...search, lost: search.lost - settled, keys, part: keys.length ? run.part + 1 : undefined },
	};
}

/**
 * One step of the search for copies that no list names any more, which a damaged list leaves behind when their mail
 * was deleted since. Such a copy is named again when its content is shown to be right. Nothing is ever removed: a list
 * that was damaged cannot tell that a restore does not need a copy, and the folder goes with its backup.
 */
export async function searchStep(
	env: CloudflareEnv,
	held: HeldCopy & { ledger: Ledger },
): Promise<{ next: BackupObjectsCopyRun; done: boolean }> {
	const { run, prefix } = held;
	const { config, readChain } = await getStorage(env);
	if (config.unread || unusableTargets(config, "backups").length) throw new StorageOutOfReachError();
	const search = run.search!;
	const stores = search.stores ?? readChain("backups").map((store) => store.id);
	const parts = run.part - 1;
	let next: BackupObjectsCopyRun;
	if (search.part === undefined) next = { ...run, search: await listStep(env, run, stores, prefix) };
	else if (search.part <= parts) next = { ...run, search: await lookupStep(env, run, prefix) };
	else next = await settleStep(env, held);
	next = moveCopyRun(next, run.step + 1);
	const { stores: left, keys } = next.search!;
	if (left?.length || keys.length) return { next, done: false };
	log.info("backup.lost_copies_searched", { prefix, recovered: next.recovered ?? 0, kept: next.kept ?? 0 });
	return { next: { ...next, search: undefined, searchUnfinished: undefined }, done: true };
}
