import { getStorage, RAW_ENV, type Proxied, type StoragePlatformEnv } from "./index";
import { objectClassOf } from "./object-classes-utils";
import { deleteObjectLocations, lookupObjectLocation, lookupObjectLocations } from "./object-locations";
import { reachObject, worstFailure } from "./out-of-reach";
import type { KiteBucket, ObjectStore, Storage } from "./types";

type MultipartOptions = Parameters<NonNullable<KiteBucket["createMultipartUpload"]>>[1];

/**
 * The first store in the chain that has the object; a failing store is skipped unless no later one has it. One that
 * could not be reached throws `StorageOutOfReachError` and one that answers but does not hand over this object `ObjectUnreadableError`, so
 * readers tell both from a file that is gone (`reachObject`).
 */
async function firstHit<T>(
	chain: ObjectStore[],
	key: string,
	read: (store: ObjectStore) => Promise<T | null>,
): Promise<T | null> {
	let failure: unknown;
	for (const store of chain) {
		try {
			const found = await reachObject(store.bucket, key, () => read(store));
			if (found) return found;
		} catch (error) {
			failure = worstFailure(failure, error);
		}
	}
	if (failure) throw failure;
	return null;
}

function groupByClass(keys: string[]) {
	const groups = new Map<ReturnType<typeof objectClassOf>, string[]>();
	for (const key of keys) {
		const objectClass = objectClassOf(key);
		groups.set(objectClass, [...(groups.get(objectClass) ?? []), key]);
	}
	return groups;
}

/** The store a cold-moved key lives on, for the one extra lookup a chain miss takes (`cold.ts`, phase 3). */
function coldStoreOf(storage: Storage, location: { storeId: string } | null): ObjectStore | null {
	return location ? storage.store(location.storeId) : null;
}

/**
 * The class's normal chain, falling back to the store `object_locations` names on a miss. A chain member
 * failing (a transient error, a blocked store) must not keep a cold-moved object from ever being tried: the
 * fallback runs even then, and only if it also comes up empty does the original error surface.
 */
async function readWithColdFallback<T>(
	env: { DB: D1Database },
	built: Storage,
	objectClass: ReturnType<typeof objectClassOf>,
	key: string,
	read: (store: ObjectStore) => Promise<T | null>,
): Promise<T | null> {
	try {
		const hit = await firstHit(built.readChain(objectClass), key, read);
		if (hit) return hit;
	} catch (error) {
		const store = coldStoreOf(built, await lookupObjectLocation(env, key));
		let failure = error;
		try {
			const fallback = store ? await reachObject(store.bucket, key, () => read(store)) : null;
			if (fallback) return fallback;
		} catch (coldError) {
			failure = worstFailure(error, coldError);
		}
		throw failure;
	}
	const store = coldStoreOf(built, await lookupObjectLocation(env, key));
	return store ? reachObject(store.bucket, key, () => read(store)) : null;
}

function requireMultipart(store: ObjectStore) {
	const { createMultipartUpload, resumeMultipartUpload } = store.bucket;
	if (!createMultipartUpload || !resumeMultipartUpload)
		throw new Error("This store does not support multipart uploads");
	return {
		create: createMultipartUpload.bind(store.bucket),
		resume: resumeMultipartUpload.bind(store.bucket),
	};
}

/**
 * `env.BUCKET` once `withStorage` wraps the env: writes go to the class's active store, reads walk the chain
 * (active, previous while migrating, default), deletes reach all three stores. `system` keys and an
 * install without stores go straight to the binding: `system` keys without reading the config at all, the others
 * after one cached config read.
 * @public Exercised by the unit tests.
 */
export function createStorageRouter(env: StoragePlatformEnv): KiteBucket {
	const binding = env.BUCKET as unknown as KiteBucket;
	const storage = () => getStorage(env);
	const router = {
		async get(key: string, options?: R2GetOptions) {
			if (objectClassOf(key) === "system") return binding.get(key, options);
			const built = await storage();
			return readWithColdFallback(env, built, objectClassOf(key), key, (store) => store.bucket.get(key, options));
		},
		async head(key: string) {
			if (objectClassOf(key) === "system") return binding.head(key);
			const built = await storage();
			return readWithColdFallback(env, built, objectClassOf(key), key, (store) => store.bucket.head(key));
		},
		async put(key: string, value: Parameters<KiteBucket["put"]>[1], options?: R2PutOptions) {
			if (objectClassOf(key) === "system") return binding.put(key, value, options);
			return (await storage()).storeForKey(key).bucket.put(key, value, options);
		},
		async delete(keys: string | string[]) {
			const list = Array.isArray(keys) ? keys : [keys];
			const built = await storage();
			for (const [objectClass, group] of groupByClass(list)) {
				for (const store of built.deleteTargets(objectClass)) await store.bucket.delete(group);
			}
			// A cold move can park a key on a store outside the normal chain (`cold.ts`); reach it too, and
			// drop the record once the object itself is actually gone, so it never blocks deleting that store
			// later. A store that cannot be reached right now (missing, blocked) keeps its record instead of
			// losing track of an object nothing has actually deleted.
			const locations = await lookupObjectLocations(env, list);
			if (locations.size) {
				const byStore = new Map<string, string[]>();
				for (const [key, storeId] of locations) byStore.set(storeId, [...(byStore.get(storeId) ?? []), key]);
				const cleared: string[] = [];
				for (const [storeId, storeKeys] of byStore) {
					const target = built.store(storeId);
					if (!target) continue;
					try {
						await target.bucket.delete(storeKeys);
						cleared.push(...storeKeys);
					} catch {
						// Reaching this store failed (a network error, a bad endpoint); its keys stay recorded
						// rather than this call failing outright and leaving every other key's record unclear.
					}
				}
				if (cleared.length) await deleteObjectLocations(env, cleared);
			}
		},
		async list(options?: R2ListOptions) {
			const store = (await storage()).storeForKey(options?.prefix ?? "");
			if (!store.bucket.list) throw new Error("This store cannot list objects");
			return store.bucket.list(options);
		},
		async createMultipartUpload(key: string, options?: MultipartOptions) {
			return requireMultipart((await storage()).storeForKey(key)).create(key, options);
		},
		resumeMultipartUpload(key: string, uploadId: string) {
			const upload = async () => requireMultipart((await storage()).storeForKey(key)).resume(key, uploadId);
			return {
				key,
				uploadId,
				uploadPart: async (...args: Parameters<R2MultipartUpload["uploadPart"]>) =>
					(await upload()).uploadPart(...args),
				abort: async () => (await upload()).abort(),
				complete: async (parts: R2UploadedPart[]) => (await upload()).complete(parts),
			};
		},
	};
	return router as unknown as KiteBucket;
}

/**
 * Installs the storage router as `env.BUCKET`. Worker bindings cannot be spread, so this is a Proxy (the pattern
 * of Mailflare 83ade98 `withStorage`); every other property is read from the original env. Idempotent: a wrapped
 * env is returned unchanged, and an env without `BUCKET` or `DB` is returned as it is.
 */
const wrapped = new WeakMap<object, object>();

export function withStorage<T extends object>(env: T): T {
	const candidate = env as T & Partial<Pick<CloudflareEnv, "BUCKET" | "DB">> & Proxied;
	if (!candidate || candidate[RAW_ENV] || !candidate.BUCKET || !candidate.DB) return env;
	const existing = wrapped.get(env);
	if (existing) return existing as T;
	let router: KiteBucket | undefined;
	const proxy = new Proxy(env, {
		get(target, property) {
			if (property === RAW_ENV) return target;
			if (property === "BUCKET") return (router ??= createStorageRouter(target as unknown as StoragePlatformEnv));
			return Reflect.get(target, property);
		},
	});
	wrapped.set(env, proxy);
	return proxy;
}
