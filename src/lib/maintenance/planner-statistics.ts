import { createLogger } from "@/lib/logger.mjs";

const logger = createLogger("maintenance");

/**
 * `0x10000` looks at every table, not only those this connection has queried; `0x02` runs ANALYZE where the
 * statistics are missing or a table has grown well past them. SQLite limits the work per index itself.
 */
const OPTIMIZE = "PRAGMA optimize=0x10002";

/**
 * Daily, after pruning: keeps the query planner's statistics (`sqlite_stat1`) present and current, on D1 and the
 * Node runtime's SQLite alike (ported from upstream Mailflare 12f7e9d).
 *
 * A database that was never analysed has none, and the planner then takes every index to be about as selective.
 * On `messages`, where many indexes start with `mailbox_id`, it guesses wrong: the threading lookup
 * (`messages_thread_idx`) and the stored-raw lookup (`messages_raw_r2_key_idx`) walk the whole mailbox instead
 * of their own index, and D1 bills every row read. Never throws: the pragma is an optimisation only.
 */
export async function refreshPlannerStatistics(env: Pick<CloudflareEnv, "DB">): Promise<boolean> {
	try {
		await env.DB.prepare(OPTIMIZE).run();
		return true;
	} catch (error) {
		logger.warn("database.planner_statistics_failed", { error });
		return false;
	}
}
