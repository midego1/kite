/**
 * A manual backup to run on the outbound queue. The export must not run inside
 * the admin request: on a large database it outlives the platform's response
 * timeout, the invocation is cancelled mid-export, and the record would stay
 * "running" forever because the runner's own catch block never executes.
 */
export type BackupRunMessage = {
	kind: "backup.run";
	backupId: string;
	/** How often this message found the backup held by another delivery and was sent again for later. */
	waits?: number;
	/**
	 * Epoch ms: the hour of a backup by schedule that found the database being restored. It has no row yet, since the
	 * schedule is in the database too; `backupId` is empty, which an older release passes over.
	 */
	scheduledAt?: number;
};
