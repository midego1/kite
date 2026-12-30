import type Database from "better-sqlite3";
import { backupRunMessage } from "@/lib/backups/queue-utils";
import { GIVEN_UP_BACKUP_ERROR, isStaleBackup, MAX_BACKUP_WAITS } from "@/lib/backups/utils";
import { createLogger } from "../../src/lib/logger.mjs";

const logger = createLogger("backups");

type RunningRow = { id: string; startedAt: number | null; createdAt: number };
type MessageRow = { id: number; waits: number | null };

const date = (seconds: number | null) => (seconds === null ? null : new Date(seconds * 1000));

/**
 * Starts the exports again that the last stop of this process cut off, instead of waiting until their claim runs out
 * (`claimBackupRun`). Only for a process that is certain to be the only one (`whenAlone`), before it reads the
 * queue: then whoever made such a backup is gone. Each gets one queue message that is due now, also a scheduled one,
 * which had none. The start time stays, so the next claim is a later one than the last. A restart counts as one of the
 * times the backup may be tried again, so one that ends the process each time does not keep Kite from starting: after
 * that it is failed. Never throws.
 */
export function resumeInterruptedBackups(db: Database.Database, queue: string, now = new Date()): number {
	try {
		return db.transaction(() => {
			const running = db
				.prepare(
					"SELECT id, started_at AS startedAt, created_at AS createdAt FROM backups WHERE status = 'running' AND r2_key IS NULL",
				)
				.all() as RunningRow[];
			return running.filter((backup) => resume(db, queue, backup, now)).length;
		})();
	} catch (error) {
		logger.error("backup.resume_failed", { error });
		return 0;
	}
}

function resume(db: Database.Database, queue: string, backup: RunningRow, now: Date): boolean {
	const messages = db
		.prepare(
			`SELECT id, json_extract(body, '$.waits') AS waits FROM node_queue_messages WHERE queue = ?
			 AND CASE WHEN json_valid(body) THEN json_extract(body, '$.kind') = ? AND json_extract(body, '$.backupId') = ? END`,
		)
		.all(queue, backupRunMessage(backup.id).kind, backup.id) as MessageRow[];
	const stale = isStaleBackup(
		{ status: "running", startedAt: date(backup.startedAt), createdAt: date(backup.createdAt) },
		now,
	);
	// One without a message that stopped long ago is the check's: a scheduled backup of days ago is of no use now.
	if (stale && !messages.length) return false;
	const waits = Math.max(0, ...messages.map((message) => message.waits ?? 0));
	for (const message of messages) db.prepare("DELETE FROM node_queue_messages WHERE id = ?").run(message.id);
	if (waits >= MAX_BACKUP_WAITS) {
		// At once: the count goes with the message, so the next restart would begin again from nothing.
		db.prepare("UPDATE backups SET status = 'failed', error = ?, completed_at = ? WHERE id = ?").run(
			GIVEN_UP_BACKUP_ERROR,
			Math.floor(now.getTime() / 1000),
			backup.id,
		);
		logger.warn("backup.resume_given_up", { backupId: backup.id });
		return false;
	}
	db.prepare("UPDATE backups SET status = 'queued' WHERE id = ?").run(backup.id);
	db.prepare(
		"INSERT INTO node_queue_messages (queue, body, attempts, available_at, created_at) VALUES (?, ?, 0, ?, ?)",
	).run(queue, JSON.stringify(backupRunMessage(backup.id, waits + 1)), now.getTime(), now.getTime());
	logger.info("backup.resumed", { backupId: backup.id, waits: waits + 1 });
	return true;
}
