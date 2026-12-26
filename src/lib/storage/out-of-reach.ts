import { AwsError } from "@/lib/aws/client";
import { loadStorageConfig } from "./config";
import { mayBeOutOfReach, type StorageConfig } from "./config-utils";
import { RAW_ENV, rawEnvOf, type Proxied } from "./index";
import { objectClassOf } from "./object-classes-utils";
import { lookupObjectLocation } from "./object-locations";
import type { ObjectClass } from "./types";

/** An object was not found while a store that could hold it cannot be used, so it is not known to be gone. */
export class StorageOutOfReachError extends Error {
	/** The store's own error code, which is what the logs keep of an error besides its name. */
	readonly code?: unknown;

	constructor(options?: { cause?: unknown; message?: string }) {
		super(options?.message ?? "The file storage cannot be reached right now. Try again in a moment.", options);
		this.name = "StorageOutOfReachError";
		const code = (options?.cause as { code?: unknown } | undefined)?.code;
		if (code !== undefined) this.code = code;
	}
}

/** Statuses of a store that refuses for now: its keys, its load or its rate limit, never the object. */
const PASSING_STATUSES = new Set([401, 403, 408, 425, 429]);
/** R2's own codes for the same: an internal error, unavailable, a lost connection, too many requests. */
const PASSING_R2_CODES = new Set(["10001", "10043", "10054", "10058"]);

/**
 * Whether a failed request says nothing about the object, only that the store could not be used just now. An answer
 * about the request itself (a range past the end, an unknown upload) is not one, and neither is an error of Kite's own.
 */
export function isStoreUnreachable(error: unknown): boolean {
	if (error instanceof StorageOutOfReachError) return true;
	if (error instanceof AwsError) return error.status < 400 || error.status >= 500 || PASSING_STATUSES.has(error.status);
	if (!(error instanceof Error)) return false;
	const r2Code = /\((\d{5})\)/.exec(error.message)?.[1];
	if (r2Code) return PASSING_R2_CODES.has(r2Code);
	// `fetch` fails with a TypeError on Node and a plain Error on Workers; a system call names its error in `code`.
	return (
		(error instanceof TypeError && /fetch|network|terminated/i.test(error.message)) ||
		error.name === "TimeoutError" ||
		error.name === "AbortError" ||
		/network connection lost|timed? ?out|internal error/i.test(error.message) ||
		/^(E(IO|ACCES|PERM|MFILE|STALE|HOSTUNREACH|NETUNREACH|AI_AGAIN|PIPE)|ECONN\w+|ETIMEDOUT|ENOTFOUND)$/.test(
			String((error as { code?: unknown }).code ?? ""),
		)
	);
}

/** Runs a request to a store; one that could not be used throws `StorageOutOfReachError`, any other error stays as it is. */
export async function reachStore<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (error instanceof StorageOutOfReachError || !isStoreUnreachable(error)) throw error;
		throw new StorageOutOfReachError({ cause: error });
	}
}

/** When a client may ask again; a store that did not resolve is looked up again every few seconds. */
const RETRY_AFTER_SECONDS = 30;

/** An answer about storage that is out of reach is over soon, so no browser or cache may keep it. */
export const OUT_OF_REACH_HEADERS = { "Retry-After": String(RETRY_AFTER_SECONDS), "Cache-Control": "no-store" };

/** The 503 of a route that needed a file out of reach, or null for any other error. `text` for a route that serves text. */
export function outOfReachResponse(error: unknown, as: "json" | "text" = "json"): Response | null {
	if (!(error instanceof StorageOutOfReachError)) return null;
	const init = { status: 503, headers: OUT_OF_REACH_HEADERS };
	return as === "text" ? new Response(error.message, init) : Response.json({ error: error.message }, init);
}

/** Reads of one object while the config keeps changing under them; each is loaded at most every few seconds. */
const MAX_READS = 3;

/**
 * Runs a read of `key` that answers null when the object is gone, and throws `StorageOutOfReachError` instead when that
 * is not certain (`mayBeOutOfReach`). `env.BUCKET` itself answers null then, because most readers can go on without
 * the object; one that would record it as lost, or go on without a file, reads through this.
 *
 * A miss counts only when the config was the same before and after the read, so it is the one the router read with;
 * when it was loaded again meanwhile, the read is repeated. It is the router's cached config: a read that finds its
 * object costs nothing more. `storeId` is a store the object's row names itself, outside the routes of its class (Drive).
 */
export async function foundOrGone<T>(
	env: CloudflareEnv,
	key: string,
	read: () => Promise<T | null>,
	storeId: string | null = null,
): Promise<T | null> {
	// Without the router the binding is the only store there is.
	if (!(env as Proxied)[RAW_ENV] || objectClassOf(key) === "system") return read();
	const raw = rawEnvOf(env);
	let config = await loadStorageConfig(raw);
	for (let tries = 0; tries < MAX_READS; tries++) {
		const found = await read();
		if (found !== null) return found;
		const after = await loadStorageConfig(raw);
		if (after === config) {
			if (await isOutOfReach(env, config, key, storeId)) throw new StorageOutOfReachError();
			return null;
		}
		config = after;
	}
	throw new StorageOutOfReachError();
}

/**
 * Whether listing the objects of a class may leave some out, because a store of its route cannot be used and the
 * router lists the default store instead. A job that walks a listing waits then.
 */
export async function mayMissObjects(env: CloudflareEnv, objectClass: ObjectClass): Promise<boolean> {
	return !!(env as Proxied)[RAW_ENV] && mayBeOutOfReach(await loadStorageConfig(rawEnvOf(env)), objectClass);
}

async function isOutOfReach(
	env: CloudflareEnv,
	config: StorageConfig,
	key: string,
	storeId: string | null,
): Promise<boolean> {
	const objectClass = objectClassOf(key);
	if (mayBeOutOfReach(config, objectClass, storeId)) return true;
	// Only a blocked store can hide a cold object; without one the router has already looked where it is recorded.
	if (![...config.stores.values()].some((store) => store.blocked)) return false;
	return mayBeOutOfReach(config, objectClass, (await lookupObjectLocation(env, key))?.storeId ?? null);
}

/** Runs a route, or the part of it that reads files, and answers the 503 above when one it needs is out of reach. */
export async function answeringOutOfReach(
	run: () => Promise<Response>,
	as: "json" | "text" = "json",
): Promise<Response> {
	try {
		return await run();
	} catch (error) {
		const answer = outOfReachResponse(error, as);
		if (answer) return answer;
		throw error;
	}
}
