import { AwsError } from "@/lib/aws/client";
import { loadStorageConfig } from "./config";
import { mayBeOutOfReach, type StorageConfig } from "./config-utils";
import { RAW_ENV, rawEnvOf, type Proxied } from "./index";
import { objectClassOf } from "./object-classes-utils";
import { lookupObjectLocation } from "./object-locations";
import { withinTime } from "./time-limit-utils";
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
 * The quick rule, for work that has to end: reads of this object failed while the store still answered a lookup. That may
 * be a lasting fault of the object, or a store that is half away; it is not certain which. A download, an export or a
 * clean-up job goes on without the object and says so. It is never taken for gone, and nothing is deleted because of it.
 *
 * Work that can wait (a waiting or received mail, a request to the assistant, a restore) must not end on this one. It
 * ends on `ObjectRefusedError` alone.
 */
export class ObjectUnreadableError extends Error {
	readonly code?: unknown;

	constructor(cause: unknown) {
		const code = (cause as { code?: unknown } | null)?.code;
		super(`The file storage does not hand over this file${typeof code === "string" ? ` (${code})` : ""}.`, { cause });
		this.name = "ObjectUnreadableError";
		if (code !== undefined) this.code = code;
	}
}

/**
 * The certain rule, for work that can wait: the store said that this object is archived (`isAnswerAboutObject`), so
 * waiting does not help.
 */
export class ObjectRefusedError extends ObjectUnreadableError {
	constructor(cause: unknown) {
		super(cause);
		this.name = "ObjectRefusedError";
	}
}

/**
 * Whether an error is the store's answer about the object itself, which is only that it is archived. A bare 403, a 5xx
 * or a lost connection never is, and neither is any `KMS.` code: the encryption key is normally that of the whole bucket,
 * and it can be enabled or connected again.
 */
export function isAnswerAboutObject(error: unknown): boolean {
	return error instanceof AwsError && error.code === "InvalidObjectState";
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
	if (error instanceof ObjectUnreadableError) return false;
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

/** How long the lookup below may take. A store that needs longer for one small question is not of use just now. */
const ANSWER_WITHIN_MS = 15_000;
/** The same after a lookup of that store ran out of time, so a page with many files does not wait that long for each. */
const ANSWER_AGAIN_WITHIN_MS = 1000;
/** How long that lasts, unless the store answers before; also when the answer comes after its time. */
const HANGS_FOR_MS = 60_000;
const hangsUntil = new WeakMap<Pick<KiteBucket, "head">, number>();

/** A lookup beside `key`, of an object that is not there. The same prefix: a store's keys may be allowed on some only. */
const ask = (bucket: Pick<KiteBucket, "head">, key: string) => bucket.head(`${key}.kite-check`);

/** Whether the store itself answers (`ask`). No answer in time is no answer. */
async function answers(bucket: Pick<KiteBucket, "head">, key: string): Promise<boolean> {
	const hangs = (hangsUntil.get(bucket) ?? 0) > Date.now();
	const question = () => ask(bucket, key).then(() => hangsUntil.delete(bucket));
	try {
		await withinTime(hangs ? ANSWER_AGAIN_WITHIN_MS : ANSWER_WITHIN_MS, question);
		return true;
	} catch (error) {
		// Only a lookup that had its full time, or a store that is merely slow would never get it again.
		if (!hangs && (error as Error | null)?.name === "TimeoutError") hangsUntil.set(bucket, Date.now() + HANGS_FOR_MS);
		return false;
	}
}

/** A failure that needs no question to the store: told apart already, or an answer that says itself what it is about. */
function asToldFailure(error: unknown): unknown {
	if (error instanceof StorageOutOfReachError || error instanceof ObjectUnreadableError || isRangeAnswer(error))
		return error;
	if (error instanceof AwsError && STORE_STATUSES.has(error.status))
		return new StorageOutOfReachError({ cause: error });
	return isAnswerAboutObject(error) ? new ObjectRefusedError(error) : null;
}

/** The store behind an error that `reachObject` made of a status: the router's own lookups need not reach that one. */
const failedStores = new WeakMap<StorageOutOfReachError, Pick<KiteBucket, "head">>();

/** `asToldFailure` of a read from `bucket`, which it notes when the status is the store's own. */
function toldBy(bucket: Pick<KiteBucket, "head">, error: unknown): unknown {
	const told = asToldFailure(error);
	if (told !== error && told instanceof StorageOutOfReachError) failedStores.set(told, bucket);
	return told;
}

/**
 * Reads one object of one store, and tells what a failure is about. An answer about the object itself throws
 * `ObjectRefusedError`. After any other failure one lookup asks whether the store answers at all (`answers`); if not, it
 * throws `StorageOutOfReachError`. If it does, the read is tried once more, for a connection that was lost, and then
 * throws `ObjectUnreadableError`; a second failure that is no clear 4xx asks the store again first, as it may have gone
 * away meanwhile. A read that works costs nothing extra; one that fails, three further requests at most.
 */
export async function reachObject<T>(
	bucket: Pick<KiteBucket, "head">,
	key: string,
	read: () => Promise<T | null>,
): Promise<T | null> {
	try {
		return await read();
	} catch (error) {
		const told = toldBy(bucket, error);
		if (told) throw told;
		if (!(await answers(bucket, key))) throw new StorageOutOfReachError({ cause: error });
	}
	try {
		return await read();
	} catch (error) {
		const told = toldBy(bucket, error);
		if (told) throw told;
		const denied = error instanceof AwsError && error.status >= 400 && error.status < 500;
		if (!denied && !(await answers(bucket, key))) throw new StorageOutOfReachError({ cause: error });
		throw new ObjectUnreadableError(error);
	}
}

/**
 * `reachObject` for a reader that must not call one object an outage. A 503 or 429 counts as the store's own there, but
 * some stores answer it for one damaged object, for good. So after such an answer a lookup asks whether the store does
 * answer; if so the read is tried once more, and then throws `ObjectUnreadableError`. Behind the router the store that
 * failed is asked itself too: a mail in cold storage is in a store that a lookup of another key never reaches.
 */
export async function reachObjectOnly<T>(
	bucket: Pick<KiteBucket, "head">,
	key: string,
	read: () => Promise<T | null>,
): Promise<T | null> {
	const ownStatus = (error: unknown) =>
		error instanceof StorageOutOfReachError &&
		error.cause instanceof AwsError &&
		STORE_STATUSES.has(error.cause.status);
	try {
		return await reachObject(bucket, key, read);
	} catch (error) {
		if (!ownStatus(error) || !(await answers(bucket, key))) throw error;
		const failed = failedStores.get(error as StorageOutOfReachError);
		if (failed && failed !== bucket && !(await answers(failed, key))) throw error;
	}
	try {
		return await reachObject(bucket, key, read);
	} catch (error) {
		throw ownStatus(error) ? new ObjectUnreadableError((error as Error).cause) : error;
	}
}

/**
 * Deletes what `remove` deletes for `items` of one store, and returns those it could not with the first error. After a
 * failure they are tried one by one while the store answers, so one object it refuses does not keep the others. `remove`
 * reports each key the store confirmed (`onDeleted`), and that one is not asked for again. The lookup has no time limit
 * of its own here: a caller that needs one has it in its `bucket` (`delete-objects.ts`).
 */
export async function removeFromStore<T>(
	bucket: Pick<KiteBucket, "head">,
	items: T[],
	keyOf: (item: T) => string,
	remove: (items: T[], onDeleted: (key: string) => void) => Promise<void>,
): Promise<{ left: T[]; error?: unknown }> {
	let error: unknown;
	const gone = new Set<string>();
	const tried = (some: T[]) =>
		remove(some, (key) => gone.add(key)).then(
			() => true,
			(failure: unknown) => {
				error ??= failure;
				return false;
			},
		);
	if (await tried(items)) return { left: [] };
	const left: T[] = [];
	const rest = items.filter((item) => !gone.has(keyOf(item)));
	for (const [index, item] of rest.entries()) {
		if (await tried([item])) continue;
		left.push(item);
		const answered = await ask(bucket, keyOf(item)).then(
			() => true,
			() => false,
		);
		if (!answered) return { left: [...left, ...rest.slice(index + 1)], error };
	}
	return { left, error };
}

/** How much a failure leaves open: whether the file is there (an outage), whether it can be read, or nothing. */
function openness(error: unknown): number {
	if (error instanceof StorageOutOfReachError) return 2;
	return error instanceof ObjectRefusedError ? 0 : 1;
}

/** The failure that counts of a file no store had: the one that leaves the most open, so nobody gives up too early. */
export function worstFailure(first: unknown, second: unknown): unknown {
	if (!first || !second) return first ?? second;
	return openness(second) > openness(first) ? second : first;
}

/** When a client may ask again; a store that did not resolve is looked up again every few seconds. */
const RETRY_AFTER_SECONDS = 30;

/** An answer about storage that is out of reach is over soon, so no browser or cache may keep it. */
export const OUT_OF_REACH_HEADERS = { "Retry-After": String(RETRY_AFTER_SECONDS), "Cache-Control": "no-store" };

/**
 * What a route says about a file it could not read: 503 while the store does not answer, 500 when it answers without
 * handing over the file; null for any other error.
 */
export function unreadableFileAnswer(
	error: unknown,
): { status: 500 | 503; error: string; headers: Record<string, string> } | null {
	if (error instanceof StorageOutOfReachError)
		return { status: 503, error: error.message, headers: OUT_OF_REACH_HEADERS };
	if (error instanceof ObjectUnreadableError)
		return { status: 500, error: error.message, headers: { "Cache-Control": "no-store" } };
	return null;
}

/** The answer above as a response, or null for any other error. `text` for a route that serves text. */
export function outOfReachResponse(error: unknown, as: "json" | "text" = "json"): Response | null {
	const answer = unreadableFileAnswer(error);
	if (!answer) return null;
	const init = { status: answer.status, headers: answer.headers };
	if (as === "text") return new Response(answer.error, init);
	const code = answer.status === 503 ? { code: "STORAGE_OUT_OF_REACH" } : {};
	return Response.json({ error: answer.error, ...code }, init);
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
