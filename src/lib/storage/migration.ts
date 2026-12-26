import { and, desc, eq, inArray } from "drizzle-orm";
import { getDb } from "@/db";
import { storageMigrations, storageRoutes } from "@/db/schema/storage";
import { newId } from "@/lib/ids";
import { createLogger } from "@/lib/logger.mjs";
import { missingColumnFromError } from "@/lib/auth/user-lookup-utils";
import { isNoSuchTableError } from "@/lib/modules/state-utils";
import { clearStorageConfigCache } from "./config";
import { DEFAULT_STORE_ID, isRoutableClass } from "./config-utils";
import { getStorage, type StoragePlatformEnv } from "./index";
import {
	ACTIVE_MIGRATION_STATUSES,
	advance,
	AUTO_FINISH_MS,
	COPY_PART_BYTES,
	copyParts,
	initialCursor,
	isLeased,
	isStalled,
	LEASE_MS,
	MAX_BATCH_OBJECTS,
	MULTIPART_COPY_THRESHOLD,
	nextPhase,
	nextSource,
	parseCursor,
	STORAGE_MIGRATE_KIND,
	takeBatch,
	type MigrationCursor,
	type MigrationSource,
	type StorageMigrateMessage,
} from "./migration-utils";
import { callStorageHook } from "./module-hooks";
import { objectClassOf } from "./object-classes-utils";
import { dropStaleLocationUnderLease, lookupObjectLocation, markOrphanCandidate } from "./object-locations";
import { purgeOldCopy } from "./migration-purge";
import { ATTACHMENT_OBJECT_ROWS_SQL } from "@/lib/email/attachment-storage-utils";
import type { ObjectStore, RoutableClass, Storage } from "./types";

const log = createLogger("storage");

/** Consecutive failed batches before a job is marked failed; the cron would otherwise retry it forever. */
const MAX_FAILURES = 5;

export type MigrationEnv = StoragePlatformEnv & Pick<CloudflareEnv, "OUTBOUND_QUEUE">;
type Job = typeof storageMigrations.$inferSelect;
type Item = { id: string; key: string; size: number | null };
type Page = { items: Item[]; exhausted: boolean };
type MigrationState = MigrationCursor & { failures?: number };

async function enqueue(env: MigrationEnv, jobId: string, delaySeconds?: number): Promise<void> {
	const message: StorageMigrateMessage = { kind: STORAGE_MIGRATE_KIND, jobId };
	await env.OUTBOUND_QUEUE.send(message, delaySeconds ? { delaySeconds } : undefined);
}

/** Offloaded HTML bodies (`src/lib/email/bodies.ts`); the column exists from migration 0074. */
const BODY_KEY_COLUMN = "html_body_key";

/**
 * Runs a query over `messages.html_body_key`, answering `whenPending` before migration 0074 added it.
 * @public Also used by `cold.ts`, whose mail sources are the same ones this file enumerates.
 */
export async function beforeBodyColumn<T>(query: () => Promise<T>, whenPending: T): Promise<T> {
	try {
		return await query();
	} catch (error) {
		if (missingColumnFromError(error) === BODY_KEY_COLUMN) return whenPending;
		throw error;
	}
}

async function countKeys(env: MigrationEnv, objectClass: RoutableClass, fromStoreId: string): Promise<number> {
	const first = async (sql: string) => Number((await env.DB.prepare(sql).first<{ n: number }>())?.n ?? 0);
	if (objectClass === "mail")
		return (
			(await first("SELECT count(*) AS n FROM messages WHERE raw_r2_key IS NOT NULL")) +
			(await first(`SELECT count(DISTINCT r2_key) AS n FROM message_attachments WHERE ${ATTACHMENT_OBJECT_ROWS_SQL}`)) +
			(await beforeBodyColumn(
				() => first(`SELECT count(*) AS n FROM messages WHERE ${BODY_KEY_COLUMN} IS NOT NULL`),
				0,
			))
		);
	if (objectClass === "backups")
		return first("SELECT count(*) AS n FROM backups WHERE r2_key IS NOT NULL AND status = 'completed'");
	return (await callStorageHook<{ count: number }>("drive", "countOnStore", { storeId: fromStoreId }))?.count ?? 0;
}

/** Inserts a queued job and sends its first message. */
export async function queueStorageMigration(
	env: MigrationEnv,
	input: { objectClass: RoutableClass; fromStoreId: string; toStoreId: string; createdByUserId: string | null },
): Promise<string> {
	const id = newId("smg");
	await getDb(env)
		.insert(storageMigrations)
		.values({
			id,
			objectClass: input.objectClass,
			fromStoreId: input.fromStoreId,
			toStoreId: input.toStoreId,
			status: "queued",
			cursor: JSON.stringify(initialCursor(input.objectClass)),
			objectsTotal: await countKeys(env, input.objectClass, input.fromStoreId),
			createdByUserId: input.createdByUserId,
		});
	await enqueue(env, id);
	return id;
}

async function d1Page(env: MigrationEnv, source: MigrationSource, after: string | null): Promise<Page> {
	const queries: Record<Exclude<MigrationSource, "drive">, string> = {
		messages: "SELECT id, raw_r2_key AS key, NULL AS size FROM messages WHERE raw_r2_key IS NOT NULL AND id > ?",
		// Rows can share an object (a forward, a send from a draft), so attachments are walked by key, each once.
		attachments: `SELECT r2_key AS id, r2_key AS key, max(size) AS size FROM message_attachments WHERE ${ATTACHMENT_OBJECT_ROWS_SQL} AND r2_key > ? GROUP BY r2_key`,
		// The key a body has is always its own (`htmlBodyObjectKey`), whatever the column holds.
		bodies: `SELECT id, 'bodies/' || id || '.html' AS key, NULL AS size FROM messages WHERE ${BODY_KEY_COLUMN} IS NOT NULL AND id > ?`,
		backups: "SELECT id, r2_key AS key, size FROM backups WHERE r2_key IS NOT NULL AND status = 'completed' AND id > ?",
	};
	const sql = `${queries[source as Exclude<MigrationSource, "drive">]} ORDER BY id LIMIT ?`;
	const results = await beforeBodyColumn(
		async () =>
			(
				await env.DB.prepare(sql)
					.bind(after ?? "", MAX_BATCH_OBJECTS)
					.all<Item>()
			).results,
		[] as Item[],
	);
	return { items: results ?? [], exhausted: (results ?? []).length < MAX_BATCH_OBJECTS };
}

/** Which store Drive lists in each pass: the source to copy, the target to verify or purge, then leftovers. */
function driveStoreFor(job: Job, cursor: MigrationCursor): string {
	if (cursor.phase === "copy") return job.fromStoreId;
	if (cursor.phase === "verify" && cursor.driveLeftovers) return job.fromStoreId;
	return job.toStoreId;
}

async function drivePage(job: Job, cursor: MigrationCursor, after: string | null): Promise<Page> {
	const page = await callStorageHook<{ objects: { id: string; key: string; size: number }[]; cursor: string | null }>(
		"drive",
		"listObjectKeys",
		{ storeId: driveStoreFor(job, cursor), cursor: after, limit: MAX_BATCH_OBJECTS },
	);
	return { items: page?.objects ?? [], exhausted: !page?.cursor };
}

/**
 * The R2 binding learns a streamed body's length from a `FixedLengthStream` wrapper; an S3 target instead takes
 * an explicit `contentLength` option (`lengthOption` below) and wraps the stream itself when signing the
 * request, so wrapping it here too would pipe it through two independent `FixedLengthStream`s nested inside one
 * another, which is fragile under real network conditions.
 */
function sized(body: ReadableStream, size: number, target: ObjectStore): ReadableStream {
	if (target.id !== DEFAULT_STORE_ID) return body;
	const Fixed = (globalThis as { FixedLengthStream?: new (length: number) => TransformStream }).FixedLengthStream;
	return Fixed ? body.pipeThrough(new Fixed(size)) : body;
}

/**
 * S3 stores take a stream only with its length; the R2 binding learns it from the FixedLengthStream instead and
 * is not given an option it does not define.
 */
function lengthOption(target: ObjectStore, length: number) {
	return (target.id === DEFAULT_STORE_ID ? {} : { contentLength: length }) as R2UploadPartOptions & R2PutOptions;
}

/**
 * Whether `etag` is shaped like a real single-part content MD5 (32 hex characters): an MD5 is always exactly
 * this shape, so this reliably catches a multipart ETag (`<hash>-<parts>`, which also encodes the part
 * boundaries used to make it, not just the bytes). It does not reliably catch SSE-KMS or SSE-C server-side
 * encryption on real AWS (round-5 review, `L3b`): those ETags are documented as not being a hash of the object
 * data, but are still 32 hex characters, the same shape a real MD5 has, so there is no way to tell them apart
 * by shape alone. The copy below still fails safe when that happens: the mismatch this lets through is caught
 * there and rejected rather than trusted, so a wrongly "comparable" ETag can corrupt nothing, only make an
 * S3-to-S3 copy off an SSE-KMS/SSE-C source retry every sweep instead of ever completing.
 */
function looksLikeContentMd5Etag(etag: string): boolean {
	return /^[0-9a-f]{32}$/i.test(etag);
}

/**
 * Whether `existing` can stand in for `head` without copying: same size, and, when both stores are real
 * S3-compatible ones (not the self-hosted file bucket, whose ETag is a random UUID rather than a content hash,
 * `sized` above), the same ETag too. A multipart object's ETag is not a simple content hash (it also encodes the
 * part boundaries used to make it), so two equal-size multipart ETags are not proof of equal bytes and two
 * unequal ones are not proof they differ; this only tightens the single-part case the plain size check missed.
 */
export function matchesExisting(
	head: R2Object,
	existing: R2Object | null,
	sourceId: string,
	targetId: string,
): boolean {
	if (!existing || existing.size !== head.size) return false;
	if (sourceId === DEFAULT_STORE_ID || targetId === DEFAULT_STORE_ID) return true;
	if (!head.etag || !existing.etag || !looksLikeContentMd5Etag(head.etag) || !looksLikeContentMd5Etag(existing.etag))
		return true;
	return head.etag === existing.etag;
}

/** The target store answered another ETag than the source has. The copy, with this `etag`, is still there. */
export class CopyMismatchError extends Error {
	constructor(readonly etag: string) {
		super("The copy's ETag does not match the source; the target store may have altered the bytes");
	}
}

/**
 * Copies one object with its metadata; large objects go part by part with ranged reads. The copy is written to
 * `targetKey`, which is `key` for a move between stores and another name for the copies full backups keep.
 * `storageClass`, used only by a same-store cold rewrite (`cold.ts`), rides along on the create/put call; a store
 * that does not understand it (a plain S3-compatible bucket) ignores the extra option.
 */
export async function copyObject(
	source: ObjectStore,
	head: R2Object,
	target: ObjectStore,
	key: string,
	targetKey = key,
	options?: { storageClass?: string; onPart?: () => Promise<void> },
): Promise<number | null> {
	const { onPart, ...rest } = options ?? {};
	const metadata = { httpMetadata: head.httpMetadata, customMetadata: head.customMetadata, ...rest };
	if (head.size > MULTIPART_COPY_THRESHOLD && target.bucket.createMultipartUpload) {
		const upload = await target.bucket.createMultipartUpload(targetKey, metadata);
		try {
			const parts = [];
			for (const part of copyParts(head.size, COPY_PART_BYTES)) {
				const range = await source.bucket.get(key, { range: { offset: part.offset, length: part.length } });
				if (!range?.body) throw new Error("The source object changed during the copy");
				parts.push(
					await upload.uploadPart(
						part.partNumber,
						sized(range.body, part.length, target),
						lengthOption(target, part.length),
					),
				);
				// Keeps a long multipart copy's lease from lapsing mid-transfer (`B3`); a no-op for a caller
				// that holds no lease, or none to renew (a first-ever move of this key).
				await onPart?.();
			}
			await upload.complete(parts);
		} catch (error) {
			await upload.abort().catch(() => undefined);
			throw error;
		}
		return head.size;
	}
	const object = await source.bucket.get(key);
	if (!object) return null;
	const body = object.size === 0 ? new Uint8Array(0) : sized(object.body, object.size, target);
	const written = await target.bucket.put(targetKey, body, { ...metadata, ...lengthOption(target, object.size) });
	// A single-part PUT's ETag is the MD5 of the bytes on both R2 and plain S3-compatible stores, so it is
	// comparable across them; the self-hosted Node runtime's file bucket makes up a random one on every write
	// instead (never a content hash), so this only compares when neither side is that store. `head.etag` can
	// still fail to look like a real content MD5 (a multipart one from the source object itself having been
	// uploaded in parts, which Drive always does, or SSE-KMS/SSE-C on AWS), in which case it is not comparable
	// to this copy's own single-part ETag even for identical bytes.
	if (
		source.id !== DEFAULT_STORE_ID &&
		target.id !== DEFAULT_STORE_ID &&
		head.etag &&
		looksLikeContentMd5Etag(head.etag) &&
		written?.etag &&
		head.etag !== written.etag
	) {
		// Never delete a copy this call has not itself recorded anywhere (`m2`, round-8 review): if this
		// mover stalled between the PUT above and this compare, a second mover could already have found this
		// exact copy (same size, so its own copy step is skipped), recorded it and deleted its own source,
		// making this the only copy left. Throwing without deleting leaves it for cleanup or the next mover to
		// judge with the full picture, instead of trusting a size-only glance at a copy nothing here owns yet.
		throw new CopyMismatchError(written.etag);
	}
	return object.size;
}

type BatchResult = { processed: number; bytes: number; errors: number; lastError: string | null; moved: string[] };

function describeError(error: unknown): string {
	return (error instanceof Error ? error.message : "Unknown error").slice(0, 300);
}

/** The first store that holds the key: the old store, then the default store for objects that never moved. */
export async function findSource(
	sources: ObjectStore[],
	key: string,
): Promise<{ store: ObjectStore; head: R2Object } | null> {
	for (const store of sources) {
		const head = await store.bucket.head(key);
		if (head) return { store, head };
	}
	return null;
}

/**
 * `chain` widened with wherever a cold move (`cold.ts`) may have put this key: wherever `object_locations`
 * says it now lives, then `target` itself (a crash between confirming a cold move's copy and recording its
 * location leaves the object there with nothing pointing to it yet, so a reader must still be able to find it
 * directly), checked before the class's normal chain. Anything that reads an object by key outside `cold.ts`
 * itself — a migration, a full backup — needs this too, or a cold-moved object reads back as missing.
 */
export async function locationAwareSources(
	env: { DB: D1Database },
	storage: Storage,
	chain: ObjectStore[],
	key: string,
	target?: string,
): Promise<ObjectStore[]> {
	const location = await lookupObjectLocation(env, key);
	const recorded = location && storage.store(location.storeId);
	const targeted = target ? storage.store(target) : null;
	const candidates = [recorded, targeted, ...chain].filter((store): store is ObjectStore => !!store);
	return [...new Set(candidates)];
}

/**
 * Copy, verify or purge one batch. Sizes are compared between the two stores' HEADs rather than D1, which records
 * decoded sizes for some objects. An object already complete on the target is never copied again.
 */
async function runItems(
	env: { DB: D1Database },
	storage: Storage,
	job: Job,
	cursor: MigrationCursor,
	items: Item[],
): Promise<BatchResult> {
	const from = storage.store(job.fromStoreId);
	const to = storage.store(job.toStoreId);
	if (!from || !to) throw new Error("A store of this migration is missing or blocked");
	const baseChain = [...new Set([from, storage.store(DEFAULT_STORE_ID)!])];
	const result: BatchResult = { processed: 0, bytes: 0, errors: 0, lastError: null, moved: [] };
	for (const item of items) {
		result.processed += 1;
		if (objectClassOf(item.key) !== job.objectClass) continue;
		try {
			if (cursor.phase === "purge") {
				await purgeOldCopy(env, from, to, job.objectClass as RoutableClass, item);
				continue;
			}
			const present = await to.bucket.head(item.key);
			// A cold move (`cold.ts`) may have already parked this key on a store outside this migration's
			// own old/default chain; without this it reads back as missing from both stores.
			const sources = await locationAwareSources(env, storage, baseChain, item.key);
			const source = await findSource(sources, item.key);
			if (!source && !present) throw new Error("An object named in the database is missing from both stores");
			if (source && !matchesExisting(source.head, present, source.store.id, to.id)) {
				const copied = await copyObject(source.store, source.head, to, item.key);
				if (copied === null) throw new Error("The object disappeared from the old store during the copy");
				result.bytes += copied;
			}
			// The object is reachable through the normal chain now (it is on `to`); a location a cold move
			// recorded outside this migration's own old/default chain is stale once that happens, and keeping
			// it would needlessly block deleting that store and have the next cold sweep move the object again.
			// The cold copy still physically sits on that store, though, so it is marked a leftover rather than
			// just forgotten, for the leftover cleanup (`cold-leftovers.ts`) to settle under its own checks. The
			// drop runs under the key's location lease and only while the row still names that store: a cleanup
			// holding the lease may be deleting another copy on the strength of this very row, and when someone
			// holds it the row stays (it names a store that had the object) for a later batch or sweep.
			if (source && source.store.id !== from.id && source.store.id !== to.id) {
				const previous = await lookupObjectLocation(env, item.key);
				if (previous && previous.storeId !== from.id && previous.storeId !== to.id)
					await dropStaleLocationUnderLease(env, item.key, previous.storeId);
				await markOrphanCandidate(env, {
					storeId: source.store.id,
					key: item.key,
					objectClass: job.objectClass,
					movedAt: previous?.movedAt ?? new Date(),
				});
			}
			result.moved.push(item.id);
		} catch (error) {
			result.errors += 1;
			result.lastError = describeError(error);
		}
	}
	return result;
}

/** Takes the job for one batch by swapping its cursor; false when another delivery holds it. */
async function claim(env: MigrationEnv, job: Job, state: MigrationState, now: number): Promise<MigrationState | null> {
	if (isLeased(state, now)) return null;
	const claimed: MigrationState = { ...state, leaseUntil: now + LEASE_MS };
	const result = await env.DB.prepare(
		`UPDATE storage_migrations SET cursor = ?, status = CASE WHEN status = 'queued' THEN 'copying' ELSE status END,
		 started_at = coalesce(started_at, ?) WHERE id = ? AND coalesce(cursor, '') = ?`,
	)
		.bind(JSON.stringify(claimed), Math.floor(now / 1000), job.id, job.cursor ?? "")
		.run();
	return (result.meta?.changes ?? 0) > 0 ? claimed : null;
}

type BatchOutcome = {
	next: MigrationState;
	processed: number;
	bytes: number;
	errors: number;
	lastError: string | null;
};

/** One page of one source: run the items, record Drive moves, and move the cursor past them. */
async function runSource(
	env: MigrationEnv,
	job: Job,
	state: MigrationState,
	source: MigrationSource,
): Promise<BatchOutcome> {
	const after = state.sources[source] ?? null;
	const page = source === "drive" ? await drivePage(job, state, after) : await d1Page(env, source, after);
	const batch = takeBatch(page.items);
	const result = await runItems(env, await getStorage(env), job, state, batch);
	const fromSource = state.phase !== "purge" && driveStoreFor(job, state) === job.fromStoreId;
	if (source === "drive" && fromSource && result.moved.length)
		await callStorageHook("drive", "markMoved", {
			ids: result.moved,
			fromStoreId: job.fromStoreId,
			toStoreId: job.toStoreId,
		});
	const exhausted = page.exhausted && batch.length === page.items.length;
	let next: MigrationState = advance(state, source, batch.at(-1)?.id ?? after, exhausted);
	// Drive's verify pass lists the target first, then whatever still names the source.
	if (source === "drive" && state.phase === "verify" && exhausted && !state.driveLeftovers)
		next = { ...next, driveLeftovers: true, sources: { ...next.sources, drive: null } };
	return {
		next,
		processed: state.phase === "copy" ? result.processed : 0,
		bytes: result.bytes,
		errors: result.errors,
		lastError: result.lastError,
	};
}

const PHASE_STATUS: Partial<Record<MigrationCursor["phase"], Job["status"]>> = {
	copy: "copying",
	verify: "verifying",
	done: "completed",
};

async function processBatch(env: MigrationEnv, job: Job, state: MigrationState): Promise<{ again: boolean }> {
	const source = nextSource(state, job.objectClass);
	const { next, processed, bytes, errors, lastError }: BatchOutcome = source
		? await runSource(env, job, state, source)
		: { next: nextPhase(state, job.objectClass), processed: 0, bytes: 0, errors: 0, lastError: null };
	const status = PHASE_STATUS[next.phase] ?? job.status;
	const final = next.phase === "done" || next.phase === "purged";
	const now = Date.now();
	await env.DB.prepare(
		`UPDATE storage_migrations SET cursor = ?, status = ?, objects_done = objects_done + ?, bytes_done = bytes_done + ?,
		 errors = errors + ?, last_error = coalesce(?, last_error), finished_at = CASE WHEN ? THEN ? ELSE finished_at END
		 WHERE id = ? AND status NOT IN ('cancelled', 'failed')`,
	)
		.bind(
			JSON.stringify({ ...next, leaseUntil: undefined, lastBatchAt: now, failures: 0 }),
			status,
			processed,
			bytes,
			errors,
			lastError,
			next.phase === "done" ? 1 : 0,
			Math.floor(now / 1000),
			job.id,
		)
		.run();
	if (lastError) log.warn("storage.migration_errors", { jobId: job.id, errors, phase: state.phase });
	return { again: !final };
}

async function loadJob(env: MigrationEnv, jobId: string): Promise<Job | null> {
	const [job] = await getDb(env).select().from(storageMigrations).where(eq(storageMigrations.id, jobId)).limit(1);
	return job ?? null;
}

function isRunnable(job: Job, state: MigrationCursor): boolean {
	if (job.status === "cancelled" || job.status === "failed") return false;
	if (job.status === "completed") return state.phase === "purge";
	return true;
}

/** The `storage.migrate` queue message: one batch, then the next message. Never throws, so the queue never retries it. */
export async function processStorageMigration(env: MigrationEnv, message: StorageMigrateMessage): Promise<void> {
	const job = await loadJob(env, message.jobId);
	if (!job || !isRoutableClass(job.objectClass)) return;
	const state = parseCursor(job.cursor, job.objectClass) as MigrationState;
	if (!isRunnable(job, state)) return;
	const claimed = await claim(env, job, state, Date.now());
	if (!claimed) return;
	try {
		const { again } = await processBatch(env, { ...job, cursor: JSON.stringify(claimed) }, claimed);
		if (again) await enqueue(env, job.id);
	} catch (error) {
		const failures = (state.failures ?? 0) + 1;
		const failed = failures >= MAX_FAILURES;
		log.error("storage.migration_batch_failed", { jobId: job.id, failures, error });
		await env.DB.prepare(
			"UPDATE storage_migrations SET cursor = ?, last_error = ?, status = CASE WHEN ? THEN 'failed' ELSE status END WHERE id = ?",
		)
			.bind(
				JSON.stringify({ ...state, leaseUntil: undefined, lastBatchAt: Date.now(), failures }),
				describeError(error),
				failed ? 1 : 0,
				job.id,
			)
			.run();
		if (!failed) await enqueue(env, job.id, 60);
	}
}

/**
 * The 5-minute cron: re-sends running jobs that stopped (a lost message, a deploy), and finishes migrations
 * completed more than 7 days ago by dropping the old store from the read chain.
 */
export async function runStorageMigrationMaintenance(env: MigrationEnv, now = new Date()): Promise<void> {
	let jobs: Job[];
	try {
		jobs = await getDb(env)
			.select()
			.from(storageMigrations)
			.where(inArray(storageMigrations.status, [...ACTIVE_MIGRATION_STATUSES, "completed"]));
	} catch (error) {
		if (isNoSuchTableError(error)) return;
		throw error;
	}
	for (const job of jobs) {
		if (!isRoutableClass(job.objectClass)) continue;
		const state = parseCursor(job.cursor, job.objectClass);
		if (job.status === "completed") {
			if (state.phase === "purge" && isStalled(state, now.getTime(), job.finishedAt?.getTime() ?? null))
				await enqueue(env, job.id);
			else if (job.finishedAt && now.getTime() - job.finishedAt.getTime() >= AUTO_FINISH_MS)
				await clearPrevious(env, job);
			continue;
		}
		if (isStalled(state, now.getTime(), job.startedAt?.getTime() ?? job.createdAt.getTime()))
			await enqueue(env, job.id);
	}
}

/** Drops the old store from the read chain, if the route still names it. */
async function clearPrevious(env: MigrationEnv, job: Job): Promise<boolean> {
	const result = await getDb(env)
		.update(storageRoutes)
		.set({ previousStoreId: null, updatedAt: new Date() })
		.where(
			and(
				eq(storageRoutes.objectClass, job.objectClass),
				eq(storageRoutes.storeId, job.toStoreId),
				eq(storageRoutes.previousStoreId, job.fromStoreId),
			),
		);
	clearStorageConfigCache();
	return (result.meta.changes ?? 0) > 0;
}

/** @public Exercised by the unit tests. */
export async function getStorageMigration(env: MigrationEnv, id: string): Promise<Job | null> {
	return loadJob(env, id);
}

/** The newest jobs, one active or recent per class first. */
export async function listStorageMigrations(env: MigrationEnv, limit = 10): Promise<Job[]> {
	try {
		return await getDb(env).select().from(storageMigrations).orderBy(desc(storageMigrations.createdAt)).limit(limit);
	} catch (error) {
		if (isNoSuchTableError(error)) return [];
		throw error;
	}
}

export async function activeMigrationFor(env: MigrationEnv, objectClass: RoutableClass): Promise<Job | null> {
	const [job] = await getDb(env)
		.select()
		.from(storageMigrations)
		.where(
			and(
				eq(storageMigrations.objectClass, objectClass),
				inArray(storageMigrations.status, [...ACTIVE_MIGRATION_STATUSES]),
			),
		)
		.limit(1);
	return job ?? null;
}

export type MigrationAction = "cancel" | "finish" | "purge-source" | "retry";
export type MigrationActionResult = { ok: true; job: Job } | { ok: false; status: number; error: string };

/** Cancel stops after the current batch; finish drops the old store from the read chain; retry restarts a failed job. */
export async function actOnStorageMigration(
	env: MigrationEnv,
	job: Job,
	action: Exclude<MigrationAction, "purge-source">,
): Promise<MigrationActionResult> {
	const db = getDb(env);
	if (action === "cancel") {
		if (!ACTIVE_MIGRATION_STATUSES.includes(job.status as (typeof ACTIVE_MIGRATION_STATUSES)[number]))
			return { ok: false, status: 409, error: "Only a running migration can be cancelled" };
		await db
			.update(storageMigrations)
			.set({ status: "cancelled", finishedAt: new Date() })
			.where(eq(storageMigrations.id, job.id));
	} else if (action === "finish") {
		if (job.status !== "completed")
			return { ok: false, status: 409, error: "Finish is available once the migration has completed" };
		await clearPrevious(env, job);
	} else {
		if (job.status !== "failed") return { ok: false, status: 409, error: "Only a failed migration can be retried" };
		const state = parseCursor(job.cursor, job.objectClass as RoutableClass);
		const status = state.phase === "purge" ? "completed" : state.phase === "verify" ? "verifying" : "copying";
		await db
			.update(storageMigrations)
			.set({ status, cursor: JSON.stringify({ ...state, failures: 0, leaseUntil: undefined }) })
			.where(eq(storageMigrations.id, job.id));
		await enqueue(env, job.id);
	}
	return { ok: true, job: (await loadJob(env, job.id))! };
}

/**
 * Deletes the old copies, each only after its object is confirmed on the new store. The route stops reading
 * the old store first, so nothing reads an object while it is deleted.
 */
export async function startStorageMigrationPurge(env: MigrationEnv, job: Job): Promise<MigrationActionResult> {
	if (job.status !== "completed")
		return { ok: false, status: 409, error: "Delete from the old store once the migration has completed" };
	const state = parseCursor(job.cursor, job.objectClass as RoutableClass);
	if (state.phase === "purge") return { ok: false, status: 409, error: "The old copies are already being deleted" };
	await clearPrevious(env, job);
	await getDb(env)
		.update(storageMigrations)
		.set({ cursor: JSON.stringify(initialCursor(job.objectClass as RoutableClass, "purge")), lastError: null })
		.where(eq(storageMigrations.id, job.id));
	await enqueue(env, job.id);
	return { ok: true, job: (await loadJob(env, job.id))! };
}
