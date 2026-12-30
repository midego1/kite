import type { RestoreCursor, RestoredBackupList, RestorePlan } from "./restore-types";
import type { KeptBackupRecord } from "./safety-types";

/**
 * validating → snapshot → restoring → completed, or → rolling_back → rolled_back when the restore fails after
 * writing. `failed` means nothing was changed, unless `needsRecovery` says the rollback could not finish either.
 */
export type RestoreJobStatus =
	"validating" | "snapshot" | "restoring" | "rolling_back" | "completed" | "rolled_back" | "failed";

/**
 * What tells a provider's notice of received mail from anything else while the tables that hold the settings are empty
 * (`noteReceiving`). A provider that is not here could not be read, or an older release began the restore.
 */
export type NotedReceiving = {
	/** SHA-256 of the token in the address SNS posts to; null when SES was not set up. */
	ses?: { tokenHash: string | null };
	/** The secret only as it stands encrypted in the database, and only until the restore ends. */
	resend?: { setUp: boolean; sealedSecret?: string };
};

/** Asks the consumer to continue restore `restoreId` at step `seq`; a message for any other step is stale. */
export type RestoreJobMessage = { kind: "backup.restore"; restoreId: string; seq: number };

/**
 * A restore's durable state, kept in a `system` object rather than a table the restore replaces, so it survives
 * the restore itself, an interrupted invocation and a restart.
 */
export type RestoreJob = {
	/** RESTORE_JOB_VERSION when written; a job of another version is restarted or rolled back, never continued. */
	version: number;
	id: string;
	status: RestoreJobStatus;
	seq: number;
	/** Held by the invocation working on the job; one left behind means that invocation died. */
	lease: { id: string; until: number } | null;
	userId: string | null;
	createdAt: string;
	updatedAt: string;
	finishedAt: string | null;
	/** The file being restored; an upload is removed when the job ends. */
	source: { key: string; upload: boolean; filename: string | null };
	/** Completed backups whose rows the restore writes back (the backup being restored). */
	kept: KeptBackupRecord[];
	plan: RestorePlan | null;
	/** The snapshot taken before anything was written, which the rollback restores. */
	safety: KeptBackupRecord | null;
	rollbackPlan: RestorePlan | null;
	cursor: RestoreCursor | null;
	/** Invocations of the current phase that died without finishing. */
	interruptions: number;
	/** Times in a row the job waited for a storage it could not read the backup from. */
	waits?: number;
	rowCount: number;
	error: string | null;
	/** When a restore before this one last put another database in place (`databaseStateOf`). */
	replacedAt?: string | null;
	/** True once a batch may have been committed: from then on a failure needs the rollback. */
	changed: boolean;
	/**
	 * The rollback did not finish either; restoring `safety` puts the previous data back. A recovery job keeps it
	 * set until it completes, and no other restore may start meanwhile.
	 */
	needsRecovery: boolean;
	/**
	 * Set on a job restoring the safety backup of a restore that could not be rolled back (`safety` is that
	 * backup): it takes no snapshot of its own and never rolls back, it only completes or stays to be recovered.
	 * `list` is what that restore did with the list of backups; an older release replaced it. `other` says that the
	 * safety backup was lost and somebody chose another backup, which is in `safety` then.
	 */
	recoveryOf: { id: string; error: string | null; list?: RestoredBackupList; other?: boolean } | null;
	/** The applied migrations when the current plan was made; a restore does not continue on a changed schema. */
	schema: string | null;
	/** Written before the tables are emptied; what recovers a half done restore takes it over. Never leaves the server. */
	receiving?: NotedReceiving;
};

/**
 * Whether the rows can be gone by. "restoring": a restore empties the tables and fills them again, so they are to be
 * read when it is over; it always ends, because the five-minute check gives up one that makes no progress for an hour.
 * "half": one stopped and could not put the data back, which lasts until somebody restores it. Else "whole".
 */
export type DatabaseState = {
	state: "whole" | "restoring" | "half";
	/** The latest restore: two looks with the same one, and it did not run, had the same database (`isSameDatabase`). */
	restoreId: string | null;
	/** Epoch ms: when it ended; null while it runs. */
	endedAt: number | null;
	/** Epoch ms: when a restore last put the data of a backup in place of what was there; undoing one is none. */
	replacedAt: number | null;
	/** The backups it still needs: the one it restores and its safety backup. */
	needs: string[];
};

/** What the admin overview and the Backups page show about the latest restore. */
export type RestoreSummary = {
	id: string;
	status: RestoreJobStatus;
	active: boolean;
	createdAt: string;
	finishedAt: string | null;
	error: string | null;
	needsRecovery: boolean;
	/** Whether this was a recovery: restoring the data from before a restore that could not be rolled back. */
	recovery: boolean;
	safetyBackup: { id: string; filename: string | null } | null;
};
