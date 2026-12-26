import { DEFAULT_STORE_ID, getStorage } from "@/lib/storage";
import { endpointPolicyFor } from "@/lib/storage/config";
import { endpointHostname, isLoopbackHostname } from "@/lib/storage/endpoint-utils";
import { lookupObjectLocation } from "@/lib/storage/object-locations";
import {
	foundOrGone,
	isStoreUnreachable,
	reachObject,
	StorageOutOfReachError,
	worstFailure,
} from "@/lib/storage/out-of-reach";
import type { KiteBucket, ObjectStore, StoreSigner } from "@/lib/storage/types";
import { markDriveObjectsCold } from "./storage-hooks";
import type { DriveRow } from "./types";

/** The store new Drive files are written to. */
export async function newDriveStore(env: CloudflareEnv): Promise<ObjectStore> {
	return (await getStorage(env)).storeFor("drive");
}

/** The bucket a file's bytes live in (`storeOfItem`). */
export async function bucketOfItem(env: CloudflareEnv, item: Pick<DriveRow, "storeId">): Promise<KiteBucket | null> {
	return (await storeOfItem(env, item))?.bucket ?? null;
}

/**
 * The store a file's row recorded; null for a store this install no longer has. One that cannot be used now, or is not
 * known because the storage config could not be read, throws `StorageOutOfReachError`, so its files never look deleted.
 */
export async function storeOfItem(env: CloudflareEnv, item: Pick<DriveRow, "storeId">): Promise<ObjectStore | null> {
	const storage = await getStorage(env);
	const storeId = item.storeId ?? DEFAULT_STORE_ID;
	const store = storage.store(storeId);
	if (!store && (storage.config.unread || storage.config.stores.get(storeId)?.blocked))
		throw new StorageOutOfReachError();
	return store;
}

/**
 * Reads a file from the store its row names, else from where a cold move recorded it (`recoverDriveStore`). Null means
 * the file is gone; a store that may hold it but cannot be reached throws `StorageOutOfReachError`. A file that is found
 * costs what the read costs.
 */
export function readDriveFile<T>(
	env: CloudflareEnv,
	item: Pick<DriveRow, "id" | "objectKey" | "storeId">,
	read: (store: ObjectStore, key: string) => Promise<T | null>,
): Promise<T | null> {
	const key = item.objectKey;
	if (!key) return Promise.resolve(null);
	const readFrom = (store: ObjectStore | null) =>
		store ? reachObject(store.bucket, key, () => read(store, key)) : null;
	return foundOrGone(
		env,
		key,
		async () => {
			let failure: unknown = null;
			try {
				const found = await readFrom(await storeOfItem(env, item));
				if (found) return found;
			} catch (error) {
				failure = error;
			}
			try {
				const recovered = await readFrom(await recoverDriveStore(env, item));
				if (recovered) return recovered;
			} catch (error) {
				failure = worstFailure(failure, error);
			}
			if (failure) throw failure;
			return null;
		},
		item.storeId,
	);
}

/**
 * Where `item`'s bytes actually are, when its own row's store does not have them: a restore can roll
 * `drive_items.store_id` back to a store a cold move already took the file off, since the row is normally the
 * only record of where a file lives. `object_locations` (`cold-move.ts`) survives that restore (merged, not
 * replaced), so this is the same fallback mail and backups get through the storage router, just reached from
 * inside the module instead. Repairs the row once the file is found, so later reads go straight to it.
 */
async function recoverDriveStore(
	env: CloudflareEnv,
	item: Pick<DriveRow, "id" | "objectKey">,
): Promise<ObjectStore | null> {
	if (!item.objectKey) return null;
	const location = await lookupObjectLocation(env, item.objectKey);
	if (!location) return null;
	const store = (await getStorage(env)).store(location.storeId);
	if (!store) return null;
	const key = item.objectKey;
	const head = await reachObject(store.bucket, key, () => store.bucket.head(key));
	if (!head) return null;
	await markDriveObjectsCold(env, {
		ids: [item.id],
		storageClass: head.storageClass ?? null,
		storeId: location.storeId,
	});
	return store;
}

/** HTTP stores stay proxied: CSP upgrades their signed URLs, except loopback explicitly allowed in dev. */
export function browserSigner(env: CloudflareEnv, store: ObjectStore | null): StoreSigner | undefined {
	const signer = store?.signer;
	if (!signer) return undefined;
	const origin = new URL(signer.origin);
	if (origin.protocol === "https:") return signer;
	if (
		origin.protocol === "http:" &&
		endpointPolicyFor(env).allowInsecure &&
		isLoopbackHostname(endpointHostname(origin.host))
	)
		return signer;
	return undefined;
}

/** Multipart operations on a bucket, which the Node file bucket and R2 both have. */
export function multipartOf(bucket: KiteBucket) {
	if (!bucket.createMultipartUpload || !bucket.resumeMultipartUpload)
		throw new Error("This store does not support multipart uploads");
	return { create: bucket.createMultipartUpload.bind(bucket), resume: bucket.resumeMultipartUpload.bind(bucket) };
}

/** Aborts a multipart upload; one the store no longer knows is fine, a store that cannot be reached throws. */
export async function abortMultipart(upload: Pick<R2MultipartUpload, "abort">): Promise<void> {
	await upload.abort().catch((error: unknown) => {
		if (isStoreUnreachable(error)) throw error;
	});
}
