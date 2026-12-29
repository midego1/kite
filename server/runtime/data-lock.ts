import Database from "better-sqlite3";
import { join } from "node:path";
import { createLogger } from "../../src/lib/logger.mjs";

const logger = createLogger("node-runtime");

const LOCK_FILE = "process.lock";
/** Kept open for as long as the process lives: closing one, also by garbage collection, gives the lock up. */
const held: Database.Database[] = [];

/**
 * Whether this process is the only one that uses the data directory. Kite runs as one process, but nothing stops
 * somebody from starting a second one beside it, or a host from starting the new version before the old one is gone.
 * The lock is SQLite's own on a file next to the database: the system gives it up when the process ends, however it
 * ends, so a lock that is there belongs to a process that is alive. False when it is taken, or could not be asked for.
 */
export function holdDataDirectory(dataDir: string): boolean {
	let lock: Database.Database | undefined;
	try {
		lock = new Database(join(dataDir, LOCK_FILE), { timeout: 0 });
		lock.exec("BEGIN EXCLUSIVE");
		held.push(lock);
		return true;
	} catch (error) {
		lock?.close();
		logger.warn("runtime.data_directory_shared", { error });
		return false;
	}
}
