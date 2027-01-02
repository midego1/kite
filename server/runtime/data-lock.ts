import Database from "better-sqlite3";
import { join } from "node:path";
import { createLogger } from "../../src/lib/logger.mjs";

const logger = createLogger("node-runtime");

const LOCK_FILE = "process.lock";
/** How long a process that starts waits for another one to be done with `work`. */
const LOCK_WAIT_MS = 5000;
/** Kept open for as long as the process lives: closing one, also by garbage collection, gives its lock up. */
const held: Database.Database[] = [];

/**
 * Runs `work` only when no other process uses the data directory, and marks it as used from then on. Kite runs as one
 * process, but nothing stops somebody from starting a second one beside it, or a host from starting the new version
 * before the old one is gone. Every process holds a shared lock for as long as it lives, whether it was alone or not,
 * so the exclusive one that `work` needs cannot be had while any other lives. The locks are SQLite's own on a file
 * next to the database: the system gives them up when the process ends, however it ends. Call it before the process
 * starts any work another one should know of. False when `work` did not run.
 */
export function whenAlone(dataDir: string, work: () => void): boolean {
	let lock: Database.Database | undefined;
	let alone = false;
	try {
		lock = new Database(join(dataDir, LOCK_FILE), { timeout: 0 });
		try {
			lock.exec("BEGIN EXCLUSIVE");
			alone = true;
			work();
			lock.exec("COMMIT");
		} catch (error) {
			if (alone) throw error;
			logger.warn("runtime.data_directory_shared", { error });
		}
		lock.pragma(`busy_timeout = ${LOCK_WAIT_MS}`);
		// Reading is what takes the shared lock; the open transaction keeps it.
		lock.exec("BEGIN; SELECT count(*) FROM sqlite_master");
		held.push(lock);
	} catch (error) {
		lock?.close();
		logger.error("runtime.data_directory_lock_failed", { error });
	}
	return alone;
}
