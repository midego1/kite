/** Where the mail objects of the database come from, copied in this order. */
export type BackupObjectSource = "messages" | "attachments" | "bodies";

/**
 * The state of a copy or restore, stored in `backups.objects_cursor`. `step` counts batches: a queue message names
 * the step it is for, so a duplicate or late message for a step already done is ignored, and `leaseUntil` keeps
 * two deliveries of the same step from running at once.
 */
type RunBase = { step: number; leaseUntil?: number };

/**
 * Why a file is not in a backup, or did not come back from one: `unreachable` (the storage was out of reach, so the
 * file may well exist), `failed` (reading or writing it failed), `gone` (every store it can be in answered that it is
 * not there) or `unknown` (written down as missing by a copy that is not `exact`, so gone or out of reach).
 */
export type MissingFileReason = "unreachable" | "failed" | "gone" | "unknown";
export type MissingFile = { key: string; why: MissingFileReason };

/** What a copy knows about the files that are not in the backup. */
export type BackupObjectsMark = {
	/**
	 * `missing` counts only files that are really gone. Copies made before this was recorded do not have it: they
	 * also wrote a file down as missing when its storage was only out of reach.
	 */
	exact?: true;
	/** The manifest is being made again, or that stopped halfway: a file can be named by an old and a new part. */
	unsettled?: true;
	/** How many of `failed` were out of reach. */
	unreachable?: number;
	/** A few of the files that are not in the backup, to name them. */
	sample?: MissingFile[];
	/**
	 * Files whose copy was refused, as its bytes were not those of the original, and could not be removed from the
	 * backup's folder for certain. `true` when there were too many to remember: then no copy counts that no part names.
	 */
	refused?: RefusedCopies;
};

export type RefusedCopies = string[] | true;

type CopyTotals = { count: number; size: number; missing: number; failed: number; unreachable: number };

/**
 * A pass over the manifest parts that copies what an earlier one could not. Its totals are counted afresh, so a
 * delivery that runs twice never counts a file twice.
 */
export type BackupObjectsAgain = CopyTotals & {
	/** How many times the copy has waited and tried again by itself. */
	tries: number;
	/** The manifest part to look at next. */
	part: number;
	/** Also look for the files written down as missing, for a copy that is not `exact`. */
	recheck?: true;
	sample: MissingFile[];
};

/**
 * A copy whose manifest turned out to be damaged lists the files of the database again, in new parts after the old
 * ones, and then cuts each old part down to the files only it names (mail deleted since the backup).
 */
export type BackupObjectsRebuild = {
	/** The old parts, and the one to cut down next once `walked`. */
	parts: number;
	part: number;
	walked?: true;
	/** Whether the old parts told a file that is gone from one that was out of reach. */
	exact: boolean;
	tries: number;
	/** What the backup counted before, which its row says until the new list is done. */
	before: CopyTotals & { sample: MissingFile[] };
};

export type BackupObjectsCopyRun = RunBase &
	Omit<BackupObjectsMark, "exact" | "unsettled"> & {
		run: "copy";
		/**
		 * The step up to which every step was run by code that tells a file that is gone from one that is out of reach;
		 * the copy is `exact` only while this is its own step. An older release keeps what it does not know in the cursor
		 * and only raises the step, so after a rollback, or beside it during a deploy, the mark no longer holds.
		 */
		exactAt?: number;
		/**
		 * The same for a first copy that has written every part once: while the Backups store is away its next part may
		 * go to the default store, because no older one can be waiting in the store that is away.
		 */
		freshAt?: number;
		/** How often in a row the step could not write or read the manifest. */
		waits?: number;
		rebuild?: BackupObjectsRebuild;
		/** This retry has rebuilt the list already. */
		rebuilt?: true;
		source: BackupObjectSource;
		/** The last row id handled from `source`, null at its start. */
		after: string | null;
		/** The number of the next manifest part. */
		part: number;
		count: number;
		size: number;
		missing: number;
		/** Every file that could not be copied, those out of reach included. */
		failed: number;
		again?: BackupObjectsAgain;
	};

export type BackupObjectsRestoreRun = RunBase & {
	run: "restore";
	/** The manifest part to restore next. */
	part: number;
	restored: number;
	present: number;
	failed: number;
	/** Files not put back because a storage was out of reach. */
	unreachable?: number;
	/** Files that are not in this backup and not in storage either. */
	absent?: number;
	sample?: MissingFile[];
	/** From the manifest when the restore started: its parts, and every file it names. */
	parts?: number;
	total?: number;
	/** Manifest parts that could not be used; the files they name are counted as failed at the end. */
	damaged?: number;
	/** How often the restore waited for a storage that was out of reach. */
	waits?: number;
	/** What the copy knew, kept while the restore uses the cursor. */
	copy?: BackupObjectsMark;
};

export type BackupObjectsRun = BackupObjectsCopyRun | BackupObjectsRestoreRun;

/** `backups.objects_restore`: what the last restore of the mail files did. */
export type BackupObjectsRestoreResult = {
	restored: number;
	present: number;
	failed: number;
	unreachable?: number;
	absent?: number;
	sample?: MissingFile[];
	finishedAt: string;
	/** True when the restore ended before it reached every file. */
	interrupted?: boolean;
};

export type BackupObjectsCopyMessage = { kind: "backup.objects.copy"; backupId: string; step: number };
export type BackupObjectsRestoreMessage = { kind: "backup.objects.restore"; backupId: string; step: number };
export type BackupObjectsDeleteMessage = { kind: "backup.objects.delete"; prefix: string; tries?: number };
export type BackupObjectsMessage = BackupObjectsCopyMessage | BackupObjectsRestoreMessage | BackupObjectsDeleteMessage;

/** One manifest part: the objects of one batch, by their own key. */
export type BackupObjectsManifestPart = {
	objects: { key: string; size: number }[];
	/** Keys the database names that no store held when the batch ran. */
	missing: string[];
	/** Keys that could not be copied. */
	failed: string[];
	/** Those of `failed` whose storage was out of reach. */
	unreachable?: string[];
};

/** `manifest.json` at the root of a full backup's object prefix, written when the copy finished. */
export type BackupObjectsManifest = {
	format: "kite-backup-objects";
	version: 1;
	backupId: string;
	/** The database backup the objects belong to. */
	database: string | null;
	completedAt: string;
	parts: number;
	objects: number;
	bytes: number;
	missing: number;
	failed: number;
	unreachable?: number;
	exact?: true;
};

/**
 * What a backup holds. `complete`: everything it was asked to hold that still existed. `incomplete`: some mail files
 * were not copied. `unknown`: it was made before Kite told a file that is gone from one that is out of reach.
 * `unfinished`: its export failed, or it or its copy is still running.
 */
export type BackupCompleteness = "complete" | "incomplete" | "unknown" | "unfinished";

/** What `GET /api/backups` adds to each row, in place of the cursor. */
export type BackupObjectsView = {
	completeness: BackupCompleteness;
	/** How many of `objectsFailed` were out of reach. */
	objectsUnreachable: number;
	/** The copy waits to try the files again that it could not copy. */
	objectsWaiting: boolean;
	/** Why retention keeps this backup although it is older than the limit; `database`: for its database alone. */
	kept: "complete" | "unknown" | "database" | null;
};

/**
 * `GET /api/backups/[id]/objects`: files that are not in the backup, and that its last restore did not bring back.
 * Never their storage key, which can hold the file name of an attachment the viewer may not see; `id` only tells
 * the entries of one answer apart.
 */
export type NamedMissingFile = { id: string; name: string; why: MissingFileReason };
export type BackupMissingFiles = { copy: NamedMissingFile[]; restore: NamedMissingFile[] };

/** A rough size of the objects a full backup would copy, from the database alone. */
export type BackupObjectsEstimate = { objects: number; bytes: number };
