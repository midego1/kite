import { loadStorageConfig } from "./config";
import { mayBeOutOfReach, type StorageConfig } from "./config-utils";
import { RAW_ENV, rawEnvOf, type Proxied } from "./index";
import { objectClassOf } from "./object-classes-utils";
import { lookupObjectLocation } from "./object-locations";

/** An object was not found while a store that could hold it cannot be used, so it is not known to be gone. */
export class StorageOutOfReachError extends Error {
	constructor() {
		super("The file storage cannot be reached right now. Try again in a moment.");
		this.name = "StorageOutOfReachError";
	}
}

/**
 * Runs a read of `key` that answers null when the object is gone, and throws `StorageOutOfReachError` instead when that
 * is not certain (`mayBeOutOfReach`). `env.BUCKET` itself answers null then, because most readers can go on without
 * the object; one that would record it as lost, or go on without a file, reads through this.
 *
 * The config is looked at before and after the read, so one that recovers meanwhile does not vouch for a miss the
 * earlier one caused. It is the router's cached config: a read that finds its object costs nothing more.
 */
export async function foundOrGone<T>(
	env: CloudflareEnv,
	key: string,
	read: () => Promise<T | null>,
): Promise<T | null> {
	// Without the router the binding is the only store there is.
	if (!(env as Proxied)[RAW_ENV] || objectClassOf(key) === "system") return read();
	const raw = rawEnvOf(env);
	const before = await loadStorageConfig(raw);
	const found = await read();
	if (found !== null) return found;
	for (const config of new Set([before, await loadStorageConfig(raw)]))
		if (await isOutOfReach(env, config, key)) throw new StorageOutOfReachError();
	return null;
}

async function isOutOfReach(env: CloudflareEnv, config: StorageConfig, key: string): Promise<boolean> {
	const objectClass = objectClassOf(key);
	if (mayBeOutOfReach(config, objectClass)) return true;
	// Only a blocked store can hide a cold object; without one the router has already looked where it is recorded.
	if (![...config.stores.values()].some((store) => store.blocked)) return false;
	return mayBeOutOfReach(config, objectClass, (await lookupObjectLocation(env, key))?.storeId ?? null);
}
