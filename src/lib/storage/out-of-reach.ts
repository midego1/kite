import { AwsError } from "@/lib/aws/client";
import { loadStorageConfig } from "./config";
import { mayBeOutOfReach, type StorageConfig } from "./config-utils";
import { RAW_ENV, rawEnvOf, type Proxied } from "./index";
import { objectClassOf } from "./object-classes-utils";
import { lookupObjectLocation } from "./object-locations";
import type { KiteBucket, ObjectClass } from "./types";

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

/**
 * The store answers, but does not hand over this one object: archived by a rule of the bucket, encrypted with a key that
 * was disabled, a damaged file. Waiting does not help, so whoever reads it goes on without it and says so; it is never
 * taken for gone either, and nothing is deleted because of it.
 */
export class ObjectRefusedError extends Error {
	readonly code?: unknown;

	constructor(cause: unknown) {
		const code = (cause as { code?: unknown } | null)?.code;
		super(`The file storage does not hand over this file${typeof code === "string" ? ` (${code})` : ""}.`, { cause });
		this.name = "ObjectRefusedError";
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
	if (error instanceof ObjectRefusedError) return false;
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

/** Statuses that are only ever about the store: it wants fewer requests or other keys. */
const STORE_STATUSES = new Set([401, 408, 425, 429, 503]);

/** Whether an error answers the question asked: a range that the object does not have. */
const isRangeAnswer = (error: unknown) =>
	(error instanceof AwsError && error.status === 416) || (error instanceof Error && /\(10039\)/.test(error.message));

/**
 * Whether the store itself answers: a lookup beside `key`, of an object that is not there. The same prefix, because a
 * store's keys may be allowed on some prefixes only.
 */
async function answers(bucket: Pick<KiteBucket, "head">, key: string): Promise<boolean> {
	try {
		await bucket.head(`${key}.kite-check`);
		return true;
	} catch {
		return false;
	}
}

/** A failure that needs no question to the store: already told apart, or an answer that is only ever about the store. */
function asToldFailure(error: unknown): unknown {
	if (error instanceof StorageOutOfReachError || error instanceof ObjectRefusedError || isRangeAnswer(error))
		return error;
	const aboutTheStore = error instanceof AwsError && STORE_STATUSES.has(error.status);
	return aboutTheStore ? new StorageOutOfReachError({ cause: error }) : null;
}

/**
 * Reads one object of one store, and tells what a failure is about. When the store itself does not answer either
 * (`answers`), it throws `StorageOutOfReachError`. When it does, the read is tried once more, for a connection that was
 * lost, and then throws `ObjectRefusedError`; a second failure that is no clear refusal asks the store again first, as
 * it may have gone away meanwhile. A read that works costs nothing extra; one that fails, three requests at most.
 */
export async function reachObject<T>(
	bucket: Pick<KiteBucket, "head">,
	key: string,
	read: () => Promise<T | null>,
): Promise<T | null> {
	try {
		return await read();
	} catch (error) {
		const told = asToldFailure(error);
		if (told) throw told;
		if (!(await answers(bucket, key))) throw new StorageOutOfReachError({ cause: error });
	}
	try {
		return await read();
	} catch (error) {
		const told = asToldFailure(error);
		if (told) throw told;
		const refusal = error instanceof AwsError && error.status >= 400 && error.status < 500;
		if (!refusal && !(await answers(bucket, key))) throw new StorageOutOfReachError({ cause: error });
		throw new ObjectRefusedError(error);
	}
}

/**
 * Deletes what `remove` deletes for `items` of one store, and returns those it could not with the first error. After a
 * failure they are tried one by one while the store answers, so one object it refuses does not keep the others.
 */
export async function removeFromStore<T>(
	bucket: Pick<KiteBucket, "head">,
	items: T[],
	keyOf: (item: T) => string,
	remove: (items: T[]) => Promise<void>,
): Promise<{ left: T[]; error?: unknown }> {
	let error: unknown;
	const tried = (some: T[]) =>
		remove(some).then(
			() => true,
			(failure: unknown) => {
				error ??= failure;
				return false;
			},
		);
	if (await tried(items)) return { left: [] };
	const left: T[] = [];
	for (const [index, item] of items.entries()) {
		if (await tried([item])) continue;
		left.push(item);
		if (!(await answers(bucket, keyOf(item)))) return { left: [...left, ...items.slice(index + 1)], error };
	}
	return { left, error };
}

/** The failure that counts of a file no store had: an outage, as the file may be there, before any other. */
export function worstFailure(first: unknown, second: unknown): unknown {
	return second instanceof StorageOutOfReachError ? second : (first ?? second);
}

/** When a client may ask again; a store that did not resolve is looked up again every few seconds. */
const RETRY_AFTER_SECONDS = 30;

/** An answer about storage that is out of reach is over soon, so no browser or cache may keep it. */
export const OUT_OF_REACH_HEADERS = { "Retry-After": String(RETRY_AFTER_SECONDS), "Cache-Control": "no-store" };

/** What a route says about a file it could not read: 503 to try again, 500 when that is no use; null for any other error. */
export function unreadableFileAnswer(
	error: unknown,
): { status: 500 | 503; error: string; headers: Record<string, string> } | null {
	if (error instanceof StorageOutOfReachError)
		return { status: 503, error: error.message, headers: OUT_OF_REACH_HEADERS };
	if (error instanceof ObjectRefusedError)
		return { status: 500, error: error.message, headers: { "Cache-Control": "no-store" } };
	return null;
}

/** The answer above as a response, or null for any other error. `text` for a route that serves text. */
export function outOfReachResponse(error: unknown, as: "json" | "text" = "json"): Response | null {
	const answer = unreadableFileAnswer(error);
	if (!answer) return null;
	const init = { status: answer.status, headers: answer.headers };
	return as === "text" ? new Response(answer.error, init) : Response.json({ error: answer.error }, init);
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
	// Without the router the binding is the only store there is; the router hands it the `system` keys as they are.
	if (!(env as Proxied)[RAW_ENV]) return read();
	if (objectClassOf(key) === "system") return reachObject(env.BUCKET, key, read);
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
