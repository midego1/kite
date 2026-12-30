import type { DatabaseState, RestoreJob } from "./restore-job-types";
import { databaseStateOf, RESTORE_JOB_KEY, wasWholeSince } from "./restore-job-utils";

/** Another invocation changed the job since it was read, so this one must stop writing. */
export class RestoreLeaseLostError extends Error {
	constructor() {
		super("Another worker took over this restore");
	}
}

/** A restore ran while rows were read, so what they said decides nothing. */
class DatabaseReplacedError extends Error {
	constructor() {
		super("The database was being restored");
	}
}

type StoredRestoreJob = { job: RestoreJob; etag: string };

export async function readRestoreJob(bucket: R2Bucket): Promise<StoredRestoreJob | null> {
	const object = await bucket.get(RESTORE_JOB_KEY);
	if (!object || !("arrayBuffer" in object)) return null;
	try {
		return { job: JSON.parse(new TextDecoder().decode(await object.arrayBuffer())) as RestoreJob, etag: object.etag };
	} catch {
		return null;
	}
}

/**
 * Writes the job only when it is still the version read as `etag`, or, with a null `etag`, only when there is no
 * job yet (R2 conditional puts; the self-hosted file bucket checks the same under a lock). Returns the new version.
 */
export async function writeRestoreJob(bucket: R2Bucket, job: RestoreJob, etag: string | null): Promise<string> {
	const written = await bucket.put(RESTORE_JOB_KEY, JSON.stringify(job), {
		httpMetadata: { contentType: "application/json" },
		onlyIf: etag ? { etagMatches: etag } : { etagDoesNotMatch: "*" },
	});
	if (!written) throw new RestoreLeaseLostError();
	return written.etag;
}

/** Whether the database can be read as it is now (`databaseStateOf`). */
export async function databaseState(env: Pick<CloudflareEnv, "BUCKET">): Promise<DatabaseState> {
	return databaseStateOf((await readRestoreJob(env.BUCKET))?.job ?? null);
}

/**
 * Whether database migrations must wait: a restore (or a recovery) is running, and a schema that changes under
 * it would no longer match its plan. Automatic and manual migrations both check this.
 */
export async function restoreBlocksMigrations(bucket: R2Bucket): Promise<boolean> {
	return (await databaseState({ BUCKET: bucket })).state === "restoring";
}

/** Refuses what a person asked for and cannot be taken back, while the database is restored or half restored. */
export class DatabaseRestoringError extends Error {
	constructor(message = "The database is being restored, so nothing was deleted. Try again when that is done.") {
		super(message);
	}
}

/** Whether the rows cannot be trusted to say what is in use, also when a restore stopped half way. */
export async function restoreIsUnderWay(env: CloudflareEnv): Promise<boolean> {
	return (await databaseState(env)).state !== "whole";
}

/**
 * Throws when a restore touched the database since `since` (epoch ms). For work that found nothing in the tables, asked
 * after they were read and before it refuses or deletes anything because of that: they may have been empty just then.
 */
export async function assertWholeSince(env: CloudflareEnv, since: number): Promise<void> {
	if (!wasWholeSince(await databaseState(env), since)) throw new DatabaseReplacedError();
}
