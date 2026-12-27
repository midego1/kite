import { getStorage, rawEnvOf, type StoragePlatformEnv } from "./index";
import { DEFAULT_STORE_ID, deleteTargets, unusableTargets } from "./config-utils";
import { objectClassOf } from "./object-classes-utils";
import { deleteObjectLocations, lookupObjectLocations } from "./object-locations";
import { removeFromStore } from "./out-of-reach";
import { deleteFromBucket, S3Bucket } from "./s3-bucket";
import type { KiteBucket, ObjectClass, ObjectStore } from "./types";

/** Bounds one request to a store that is not the binding, so a store that hangs cannot hold what asked for the delete. */
export const DELETE_TIMEOUT_MS = 20_000;

/** The keys a delete may have left behind, and in which stores; no store at all means that any may hold them. */
export type LeftBehind = { keys: string[]; stores: string[] };

function groupByClass(keys: readonly string[]): Map<ObjectClass, string[]> {
	const groups = new Map<ObjectClass, string[]>();
	for (const key of keys) {
		const objectClass = objectClassOf(key);
		groups.set(objectClass, [...(groups.get(objectClass) ?? []), key]);
	}
	return groups;
}

/** What a delete could not do: per store, and the keys of which it is not known where they are. */
class Leftovers {
	private readonly keys = new Set<string>();
	private readonly stores = new Set<string>();
	private anywhere = false;
	/** The first failure of a store in the class's own chain. */
	failure: { error: unknown } | null = null;

	add(keys: readonly string[], storeId: string | null, error?: unknown) {
		for (const key of keys) this.keys.add(key);
		if (storeId) this.stores.add(storeId);
		else this.anywhere = true;
		if (error !== undefined) this.failure ??= { error };
	}

	result(): LeftBehind {
		return { keys: [...this.keys], stores: this.anywhere ? [] : [...this.stores] };
	}
}

/**
 * Deletes `keys` from every store that may hold them: those of the class's route and the one a cold move recorded. A
 * store that fails does not keep the others from being asked. `left` names what may still be there, also in a store
 * that is left out because it is out of reach just now, about which `env.BUCKET.delete` says nothing. `failure` is
 * what `env.BUCKET.delete` throws.
 */
export async function deleteFromEveryStore(
	env: StoragePlatformEnv,
	keys: string[],
	timeoutMs?: number,
): Promise<{ left: LeftBehind; failure: { error: unknown } | null }> {
	const left = new Leftovers();
	const storage = await getStorage(env);
	for (const [objectClass, group] of groupByClass(keys)) {
		for (const store of storage.deleteTargets(objectClass))
			await deleteFromBucket(store.bucket, group, { timeoutMs }).catch((error: unknown) =>
				left.add(group, store.id, error),
			);
		// The saved stores could not be read, so one may be missing here.
		if (storage.config.unread && objectClass !== "system") left.add(group, null);
		for (const storeId of unusableTargets(storage.config, objectClass)) left.add(group, storeId);
	}
	// A cold move can park a key on a store outside the normal chain (`cold.ts`); reach it too, and drop the record
	// once the object itself is actually gone, so it never blocks deleting that store later. A store that cannot be
	// reached right now (missing, blocked) keeps its record instead of losing track of an object nothing has deleted.
	let locations: Map<string, string>;
	try {
		locations = await lookupObjectLocations(env, keys);
	} catch (error) {
		left.add(keys, null, error);
		return { left: left.result(), failure: left.failure };
	}
	const cleared: string[] = [];
	for (const [storeId, storeKeys] of groupByStore(locations)) {
		const target = storage.store(storeId);
		if (!target) {
			left.add(storeKeys, storeId);
			continue;
		}
		try {
			await deleteFromBucket(target.bucket, storeKeys, { timeoutMs });
			cleared.push(...storeKeys);
		} catch {
			// Its keys stay recorded rather than this call failing outright and leaving every other record unclear.
			left.add(storeKeys, storeId);
		}
	}
	if (cleared.length) await deleteObjectLocations(env, cleared);
	return { left: left.result(), failure: left.failure };
}

function groupByStore(locations: ReadonlyMap<string, string>): Map<string, string[]> {
	const byStore = new Map<string, string[]>();
	for (const [key, storeId] of locations) byStore.set(storeId, [...(byStore.get(storeId) ?? []), key]);
	return byStore;
}

/** How long a store that did not answer is left alone, so many waiting deletes do not each wait for it. */
const AWAY_MS = 60_000;
/** One round's time for a store, well inside what a queue run may take. */
const ROUND_BUDGET_MS = 60_000;
const ANSWER_TRIES = 3;
/** By binding and store id, like the built stores of `getStorage`. */
const awayUntil = new WeakMap<object, Map<string, number>>();

/** Fails after `ms`, for a request that has no time limit of its own. */
async function within<T>(ms: number, run: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new DOMException("The file storage did not answer in time", "TimeoutError")), ms);
	});
	try {
		return await Promise.race([run, late]);
	} finally {
		clearTimeout(timer);
	}
}

/** Deletes `keys` from one store, one by one after a failure (`removeFromStore`), and returns those it could not. */
async function deleteWhatItCan(away: Map<string, number>, store: ObjectStore, keys: string[]) {
	if ((away.get(store.id) ?? 0) > Date.now()) return { left: keys };
	const deadline = performance.now() + ROUND_BUDGET_MS;
	const request = <T>(run: () => Promise<T>) => {
		const time = Math.min(DELETE_TIMEOUT_MS, deadline - performance.now());
		return time > 0 ? within(time, run()) : Promise.reject(new Error("Out of time for this round"));
	};
	const bucket: Pick<KiteBucket, "head"> = {
		// Asked more than once, so one lost connection does not end the round.
		async head(key: string) {
			for (let tries = 1; ; tries++) {
				try {
					return await request(() => store.bucket.head(key));
				} catch (error) {
					if (tries < ANSWER_TRIES) continue;
					away.set(store.id, Date.now() + AWAY_MS);
					throw error;
				}
			}
		},
	};
	return removeFromStore(
		bucket,
		keys,
		(key) => key,
		// An S3 store ends by itself at the deadline, so no delete goes on after the round, when the rows it was checked
		// against may have changed. The binding takes all keys in one request.
		(some, onDeleted) =>
			store.bucket instanceof S3Bucket
				? store.bucket.delete(some, { timeoutMs: DELETE_TIMEOUT_MS, deadline, onDeleted })
				: request(() => store.bucket.delete(some)),
	);
}

/**
 * Another try for what an earlier delete left behind. `left` is still to be deleted; `lost` is on a store Kite no
 * longer has, so no later try can reach it. A store that is out of reach is not asked at all.
 */
export async function deleteAgain(
	env: StoragePlatformEnv,
	{ keys, stores }: LeftBehind,
): Promise<{ left: LeftBehind; lost: LeftBehind; error?: unknown }> {
	const storage = await getStorage(env);
	const { config } = storage;
	const locations = await lookupObjectLocations(env, keys);
	const byStore = new Map<string, Set<string>>();
	const ask = (storeId: string, some: readonly string[]) => {
		const id = config.stores.get(storeId)?.sameAsBinding ? DEFAULT_STORE_ID : storeId;
		byStore.set(id, new Set([...(byStore.get(id) ?? []), ...some]));
	};
	for (const storeId of stores) ask(storeId, keys);
	if (!stores.length)
		for (const [objectClass, group] of groupByClass(keys))
			for (const id of [...deleteTargets(config, objectClass), ...unusableTargets(config, objectClass)]) ask(id, group);
	for (const [storeId, some] of groupByStore(locations)) ask(storeId, some);

	const binding = rawEnvOf(env).BUCKET as unknown as object;
	const away = awayUntil.get(binding) ?? new Map<string, number>();
	awayUntil.set(binding, away);
	const left = new Leftovers();
	const lost = new Leftovers();
	for (const [storeId, some] of byStore) {
		const store = storage.store(storeId);
		if (!store) {
			const removed = !config.unread && !config.stores.has(storeId);
			(removed ? lost : left).add([...some], storeId);
			continue;
		}
		const result = await deleteWhatItCan(away, store, [...some]);
		if (result.left.length) left.add(result.left, storeId, result.error);
	}
	// Which stores there are is not certain, so the ones asked just now may not have been all.
	if (config.unread && !stores.length) left.add(keys, null);
	const remaining = new Set([...left.result().keys, ...lost.result().keys]);
	const cleared = [...locations.keys()].filter((key) => !remaining.has(key));
	if (cleared.length) await deleteObjectLocations(env, cleared);
	return { left: left.result(), lost: lost.result(), error: left.failure?.error };
}
