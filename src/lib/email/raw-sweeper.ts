import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "@/db";
import { inJsonArray, queryInChunks } from "@/db/chunk-utils";
import { messages } from "@/db/schema";
import { storageMigrations } from "@/db/schema/storage";
import { databaseState } from "@/lib/backups/restore-job-store";
import type { DatabaseState } from "@/lib/backups/restore-job-types";
import { isSameDatabase, mayCleanUp } from "@/lib/backups/restore-job-utils";
import { createLogger } from "@/lib/logger.mjs";
import { isNoSuchTableError } from "@/lib/modules/state-utils";
import { mayMissObjects } from "@/lib/storage/out-of-reach";
import { ACTIVE_MIGRATION_STATUSES } from "@/lib/storage/migration-utils";
import {
	dueRawObjects,
	parseRawSweepState,
	queuedRawKeys,
	RAW_SWEEP_LOOKUP_CHUNK,
	RAW_SWEEP_MAX_PAGES,
	RAW_SWEEP_PAGE_SIZE,
	RAW_SWEEP_PREFIX,
	RAW_SWEEP_STATE_KEY,
	type RawSweepObject,
} from "./raw-sweeper-utils";

const logger = createLogger("raw-sweeper");

type RawSweepBlock = "storage_unreachable" | "storage_migration" | "restore";

export type RawSweepResult =
	{ skipped: RawSweepBlock } | { skipped: null; scanned: number; removed: number; after: string | null };

/**
 * A Mail-class storage migration copies objects between stores and lists only one of them; a restore replaces the
 * `messages` rows the reference check reads, and one that stopped half way leaves some out until the data is put back.
 * Both make an object look unreferenced that is not, so the sweep waits. For a week after a restore it waits too: only
 * the backups made since the restored one still name the mail that came in between (`mayCleanUp`). It also waits for a Mail store that cannot be
 * used: the listing would be another store's, and move the saved position.
 */
async function sweepBlockedBy(env: CloudflareEnv, database: DatabaseState, now: Date): Promise<RawSweepBlock | null> {
	if (await mayMissObjects(env, "mail")) return "storage_unreachable";
	try {
		const [running] = await getDb(env)
			.select({ id: storageMigrations.id })
			.from(storageMigrations)
			.where(
				and(
					eq(storageMigrations.objectClass, "mail"),
					inArray(storageMigrations.status, [...ACTIVE_MIGRATION_STATUSES]),
				),
			)
			.limit(1);
		if (running) return "storage_migration";
	} catch (error) {
		// Before migration 0065 there are no storage migrations to wait for.
		if (!isNoSuchTableError(error)) throw error;
	}
	return mayCleanUp(database, now.getTime()) ? null : "restore";
}

/** The intake objects pending self-hosted queue messages still name (`node_queue_messages`, Node only). */
async function pendingQueueKeys(env: CloudflareEnv): Promise<Set<string>> {
	const table = await env.DB.prepare(
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'node_queue_messages'",
	).first();
	if (!table) return new Set();
	const { results } = await env.DB.prepare(
		`SELECT body FROM node_queue_messages WHERE body LIKE '%"rawR2Key"%${RAW_SWEEP_PREFIX}%'`,
	).all<{ body: string }>();
	return new Set(results.flatMap((row) => queuedRawKeys(row.body)));
}

/** The keys among `keys` a stored message still names in `raw_r2_key` (copies in other mailboxes share one). */
async function referencedKeys(env: CloudflareEnv, keys: string[]): Promise<Set<string>> {
	const db = getDb(env);
	const rows = await queryInChunks(
		keys,
		(chunk) =>
			db.selectDistinct({ key: messages.rawR2Key }).from(messages).where(inJsonArray(messages.rawR2Key, chunk)),
		RAW_SWEEP_LOOKUP_CHUNK,
	);
	return new Set(rows.flatMap((row) => (row.key ? [row.key] : [])));
}

async function readPosition(env: CloudflareEnv): Promise<string | null> {
	const object = await env.BUCKET.get(RAW_SWEEP_STATE_KEY);
	return parseRawSweepState(object ? await object.text() : null)?.after ?? null;
}

async function writePosition(env: CloudflareEnv, after: string): Promise<void> {
	await env.BUCKET.put(RAW_SWEEP_STATE_KEY, JSON.stringify({ version: 1, after }), {
		httpMetadata: { contentType: "application/json" },
	});
}

/**
 * The daily safety net behind the early-return cleanup in `processInboundMessage` (Mailflare #219): deletes raw MIME
 * under `inbound/` that no message references and no pending queue message names, once it is a week old (a message the
 * queue dropped after its last retry, a crash between storing and enqueueing). Walks the prefix in key order from where
 * the last run stopped, a capped number of pages per run, and never deletes anything else.
 */
export async function sweepOrphanedRawMail(
	env: CloudflareEnv,
	now = new Date(),
	options: { pageSize?: number; maxPages?: number } = {},
): Promise<RawSweepResult> {
	const database = await databaseState(env);
	const blocked = await sweepBlockedBy(env, database, now);
	if (blocked) {
		logger.info("email.raw_sweep_skipped", { reason: blocked });
		return { skipped: blocked };
	}
	const queued = await pendingQueueKeys(env);
	let after = await readPosition(env);
	let scanned = 0;
	let removed = 0;
	const deleted: { first?: string; last?: string } = {};
	for (let page = 0; page < (options.maxPages ?? RAW_SWEEP_MAX_PAGES); page++) {
		const listing = await env.BUCKET.list({
			prefix: RAW_SWEEP_PREFIX,
			limit: options.pageSize ?? RAW_SWEEP_PAGE_SIZE,
			...(after ? { startAfter: after } : {}),
		});
		const { due, reachedYoung } = dueRawObjects(listing.objects as RawSweepObject[], now);
		if (!due.length) break;
		const referenced = await referencedKeys(env, due);
		// Asked again, because a restore may have started while the rows were read. The next run judges this page.
		if (!isSameDatabase(database, await databaseState(env))) {
			logger.info("email.raw_sweep_skipped", { reason: "restore", scanned, removed });
			return { skipped: "restore" };
		}
		const orphans = due.filter((key) => !referenced.has(key) && !queued.has(key));
		if (orphans.length) {
			await env.BUCKET.delete(orphans);
			deleted.first ??= orphans[0];
			deleted.last = orphans[orphans.length - 1];
		}
		scanned += due.length;
		removed += orphans.length;
		after = due[due.length - 1];
		await writePosition(env, after);
		if (reachedYoung || !listing.truncated) break;
	}
	// Keys carry a time and an id, never an address; the range is enough to find what was removed in the bucket's logs.
	logger.info("email.raw_sweep", { scanned, removed, firstRemoved: deleted.first, lastRemoved: deleted.last });
	return { skipped: null, scanned, removed, after };
}
