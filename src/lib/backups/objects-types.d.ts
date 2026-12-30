/** Where the mail objects of the database come from, copied in this order. */
export type BackupObjectSource = "messages" | "attachments" | "bodies";

/**
 * The state of a copy or restore, stored in `backups.objects_cursor`. `step` counts batches: a queue message names
 * the step it is for, so a duplicate or late message for a step already done is ignored, and `leaseUntil` keeps
 * two deliveries of the same step from running at once.
 */
type RunBase = {
	step: number;
	leaseUntil?: number;
	/** Names the delivery that holds the step, so no two of them ever save the same cursor. */
	claim?: string;
	/**
	 * How often a step was taken over from a delivery that stopped. It holds only for its own step: an older release
	 * keeps what it does not know in the cursor and only raises the step.
	 */
	takenOver?: { step: number; times: number };
	/** While `step` is below it, a step does one file at a time (`atOnce`), so that the file that stops workers shows. */
	aloneUntil?: number;
	/** The one file `step` is doing, and how often it was begun; there while the file is not done (`tryFile`). */
	trying?: { key: string; step: number; times: number };
	/** Files given up in this run, each after it stopped every worker that tried it alone. Not touched again in it. */
	stuck?: string[];
};

/**
 * Why a file is not in a backup, or did not come back from one: `unreachable` (the storage was out of reach, so the
 * file may well exist), `failed` (reading or writing it failed), `gone` (every store it can be in answered that it is
 * not there), `unknown` (written down as missing by a copy that is not `exact`, so gone or out of reach), `unverified`
 * (a copy that no list named was found, and nothing shows that its content is right) or `size` (its copy has another
 * size than the list gives it, and no checksum shows that it is right).
 */
export type MissingFileReason = "unreachable" | "failed" | "gone" | "unknown" | "unverified" | "size";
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
	/** Of refused copies that were read and differ from their original: which copy of which original (`refusalOf`). */
	refusedFrom?: Record<string, string>;
	/** A restore could not read a part of the list and has counted its files as failed; Retry makes the list again. */
	listDamaged?: true;
	/** Copies that no list named any more, found in the folder, checked and named again. */
	recovered?: number;
	/** The folder could not be searched to its end for such copies. */
	searchUnfinished?: true;
	/** Where the search stopped, so that Retry goes on from there. */
	search?: BackupObjectsSearch;
	/**
	 * A delivery that lost its step may still write one of the parts up to this number, so none of them is written in
	 * its own place any more: each new version gets a name of its own (`partNames`).
	 */
	contested?: number;
	/** The parts whose file is not the one their number gives, with what is added to its name. */
	partNames?: PartNames;
} & ContentTotals;

export type PartNames = Record<string, string>;

/** What is known of the content of copies; absent for none, and in what an older release wrote. */
type ContentTotals = {
	/** How many of the copied files could not be compared with their original yet. */
	unchecked?: number;
	/** How many copied files are not what the original is now, while the copy is what it was. */
	changed?: number;
	/** How many of `failed` are copies that were found and cannot be checked, so they are not used. */
	kept?: number;
};

export type RefusedCopies = string[] | true;

export type CopyTotals = {
	count: number;
	size: number;
	missing: number;
	failed: number;
	unreachable: number;
} & ContentTotals;

/**
 * A pass over the manifest parts that copies what an earlier one could not. Its totals are counted afresh, so a
 * delivery that runs twice never counts a file twice.
 */
export type BackupObjectsAgain = CopyTotals & {
	/** How many times the copy has waited and tried again by itself. */
	tries: number;
	/** The manifest part to look at next. */
	part: number;
	/** Files of that part this pass has looked at, when one message could not look at them all. */
	looked?: string[];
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

/**
 * After a damaged list was made again: walks the backup's folder for copies that neither the database nor any part
 * names. It takes some keys, leaves out those a part names, settles the rest, and goes on with the next ones. The copy
 * is finished without it, so it may end at any time.
 */
export type BackupObjectsSearch = {
	/** Files of the damaged list that nothing names yet; they are among `failed`. */
	lost: number;
	/** The stores still to walk, the current one first; absent until the first step. */
	stores?: string[];
	/** The last key listed in it. */
	after?: string;
	/** The continuation token to go on from, when a store gave many empty pages in a row. */
	cursor?: string;
	/** Files not named by the database, by their own key. */
	keys: string[];
	/** The part to look for them in next; absent while listing. */
	part?: number;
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
		/**
		 * Met while the list was made again: copies of another size than their original, with the size the old list gives
		 * the file (null as long as it is not known). It tells a torn copy from an original that went bad.
		 */
		oddSizes?: Record<string, number | null>;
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
	/** How many files of that part are done, after a delivery that took the step over and did only some of them. */
	within?: { part: number; done: number };
	restored: number;
	present: number;
	failed: number;
	/** How many of `restored` were put back without anything that shows that their content is right. */
	unchecked?: number;
	/** How many of `failed` were refused because their copy has another size than the list gives it. */
	wrongSize?: number;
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
	unchecked?: number;
	/** Of `failed`, as in `BackupObjectsRestoreRun`. */
	wrongSize?: number;
	unreachable?: number;
	absent?: number;
	sample?: MissingFile[];
	finishedAt: string;
	/** True when the restore ended before it reached every file. */
	interrupted?: boolean;
};

/** `round`: how many messages for this step were used up before this one. */
type StepOfBackup = { backupId: string; step: number; round?: number };
export type BackupObjectsCopyMessage = { kind: "backup.objects.copy" } & StepOfBackup;
export type BackupObjectsRestoreMessage = { kind: "backup.objects.restore" } & StepOfBackup;
export type BackupObjectsDeleteMessage = {
	kind: "backup.objects.delete";
	prefix: string;
	tries?: number;
	/** The second look at a folder that was emptied, for files that came too late. */
	late?: true;
};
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
	/** Those of `objects` whose content could not be compared with the original. */
	unchecked?: string[];
	/** Those of `objects` whose original holds something else now. */
	changed?: string[];
	/** Copies in the folder that nothing shows to be right. A restore does not use them. */
	kept?: string[];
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
	/** Copies that could not be compared with their original, and those whose original has changed since. */
	objectsUnchecked: number;
	objectsChanged: number;
	/** After a damaged list was made again: copies found and used again, and found but not usable. */
	objectsRecovered: number;
	objectsKept: number;
	objectsSearchUnfinished: boolean;
	/** `objectsMissing` may only have been out of reach: they were not looked for with an exact copy. */
	objectsMissingUnknown: boolean;
	/** The copy waits to try the files again that it could not copy. */
	objectsWaiting: boolean;
	/** The database is being restored, and the rest of this backup is made when that is over. */
	waitsForRestore: boolean;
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
