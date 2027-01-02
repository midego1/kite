import type { BackupRunMessage } from "./queue-types";

/** The queue body that asks the consumer to export the database for `backupId`. */
export function backupRunMessage(backupId: string, waits = 0): BackupRunMessage {
	return { kind: "backup.run", backupId, ...(waits ? { waits } : {}) };
}

export function isBackupRunMessage(payload: unknown): payload is BackupRunMessage {
	return (
		typeof payload === "object" &&
		payload !== null &&
		(payload as { kind?: unknown }).kind === "backup.run" &&
		typeof (payload as { backupId?: unknown }).backupId === "string"
	);
}
