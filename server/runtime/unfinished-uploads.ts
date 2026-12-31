import { lstat, readdir, rmdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { databaseState } from "@/lib/backups/restore-job-store";
import { isSameDatabase, mayCleanUp } from "@/lib/backups/restore-job-utils";
import { rawEnvOf } from "@/lib/storage";
import { createLogger } from "../../src/lib/logger.mjs";

const logger = createLogger("unfinished-uploads");

const HOUR_MS = 60 * 60_000;
/**
 * How long nothing was written to an upload before it is cleared, as long as R2 keeps one. Only Drive goes on with an
 * upload that was cut off, for three days after it began (`DRIVE_UPLOAD_RESUME_MS`). An export or a copy never does: it
 * makes a new one each time, also after it waited, so what it left has no use any more.
 */
const UNFINISHED_UPLOAD_MS = 7 * 24 * HOUR_MS;
/** How long it has to look the same to this process, by a clock that nobody can set. */
const SAME_FOR_MS = HOUR_MS;
/** The maintenance looks every five minutes; a folder that stays unreadable is said once a day. */
const SAY_AGAIN_MS = 24 * HOUR_MS;

/** As `FileBucket` names them. Anything else in the folder is not its own, and is left alone. */
const UPLOAD_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const UPLOAD_FILE = /^(?:upload\.json|part-\d{1,5}(?:\.[\da-f-]{36}\.partial)?)$/;

type Upload = { files: string[]; newest: number };

export const isGone = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/**
 * When something on the disk is left over: `UNFINISHED_UPLOAD_MS` old by the times on the disk, and unchanged since a
 * look at least an hour ago. The last also covers a clock that was put forward while another process on the same folder
 * writes. `elapsed` is a clock in ms that only runs on, so not the time of day.
 */
export class Looks {
	private readonly seen = new Map<string, { newest: number; since: number }>();

	constructor(private readonly elapsed: () => number) {}

	isOld = (newest: number, now: Date) => now.getTime() - newest >= UNFINISHED_UPLOAD_MS;

	/** One look at `name`, last changed at `newest`: whether it is left over. */
	isLeft(name: string, newest: number, now: Date): boolean {
		if (!this.isOld(newest, now)) {
			this.seen.delete(name);
			return false;
		}
		const since = this.isSame(name, newest) ? this.seen.get(name)!.since : this.elapsed();
		this.seen.set(name, { newest, since });
		return this.elapsed() - since >= SAME_FOR_MS;
	}

	/** Whether it still is as it was at the last look. */
	isSame(name: string, newest: number): boolean {
		return this.seen.get(name)?.newest === newest;
	}

	/** Forgets all but these: whatever is seen again later is new. */
	keepOnly(names: ReadonlySet<string>) {
		for (const name of this.seen.keys()) if (!names.has(name)) this.seen.delete(name);
	}
}

/** The uploads in parts that `FileBucket` has under way, each a folder in `directory`, and which of them nobody ends. */
export class UnfinishedUploads {
	private readonly used = new Map<string, number>();
	/** When it was last said of an upload that it cannot be read. */
	private readonly said = new Map<string, number>();
	private readonly looks: Looks;

	/** `elapsed` as in `Looks`. */
	constructor(
		private readonly directory: string,
		private readonly elapsed: () => number = () => performance.now(),
	) {
		this.looks = new Looks(elapsed);
	}

	/** This process works on the upload. */
	use(uploadId: string) {
		this.used.set(uploadId, this.elapsed());
	}

	/** It is completed or given up, folder and all. */
	end(uploadId: string) {
		this.used.delete(uploadId);
	}

	private isUsed(uploadId: string): boolean {
		const at = this.used.get(uploadId);
		return at !== undefined && this.elapsed() - at < UNFINISHED_UPLOAD_MS;
	}

	/** What the folder holds and when that last changed, or null when it is no folder of ours. Follows no link. */
	private async read(uploadId: string): Promise<Upload | null> {
		const folder = join(this.directory, uploadId);
		const info = await lstat(folder);
		if (!info.isDirectory()) return null;
		const files = await readdir(folder);
		let newest = info.mtimeMs;
		for (const name of files) {
			const file = await lstat(join(folder, name));
			if (!file.isFile() || !UPLOAD_FILE.test(name)) return null;
			newest = Math.max(newest, file.mtimeMs);
		}
		return { files, newest };
	}

	/**
	 * The uploads nobody goes on with: left over as `Looks` says, and not touched by this process in that time.
	 */
	async abandoned(now: Date): Promise<string[]> {
		const looked = new Set<string>();
		const found: string[] = [];
		const folders = await this.folders();
		for (const uploadId of this.said.keys()) if (!folders.includes(uploadId)) this.said.delete(uploadId);
		for (const uploadId of folders) {
			// One that ends meanwhile is gone, and one that cannot be read stays, without holding up the others.
			const upload = await this.read(uploadId).catch((error: unknown) => {
				if (!isGone(error)) this.sayUnreadable(uploadId, error);
				return null;
			});
			if (!upload || this.isUsed(uploadId)) continue;
			looked.add(uploadId);
			if (this.looks.isLeft(uploadId, upload.newest, now)) found.push(uploadId);
		}
		this.looks.keepOnly(looked);
		return found;
	}

	private sayUnreadable(uploadId: string, error: unknown) {
		const before = this.said.get(uploadId);
		if (before !== undefined && this.elapsed() - before < SAY_AGAIN_MS) return;
		this.said.set(uploadId, this.elapsed());
		logger.warn("storage.unfinished_upload_unreadable", { uploadId, error });
	}

	private async folders(): Promise<string[]> {
		try {
			if (!(await lstat(this.directory)).isDirectory()) return [];
			return (await readdir(this.directory)).filter((name) => UPLOAD_ID.test(name));
		} catch (error) {
			if (isGone(error)) return [];
			throw error;
		}
	}

	/** Removes an upload that still is as `abandoned` found it, file by file, so nothing below a link is reached. */
	async remove(uploadId: string): Promise<boolean> {
		const upload = await this.read(uploadId);
		if (!upload || this.isUsed(uploadId) || !this.looks.isSame(uploadId, upload.newest)) return false;
		const folder = join(this.directory, uploadId);
		// Without this file no part can be added and nothing completed.
		for (const name of upload.files.sort((a, b) => Number(b === "upload.json") - Number(a === "upload.json")))
			await unlink(join(folder, name));
		await rmdir(folder);
		return true;
	}
}

/** Those of `uploadIds` that a file in Drive still goes by; its own daily purge ends them. */
async function namedByDrive(env: CloudflareEnv, uploadIds: string[]): Promise<Set<string>> {
	const { results } = await env.DB.prepare(
		"SELECT upload_id AS id FROM drive_items WHERE upload_id IN (SELECT value FROM json_each(?))",
	)
		.bind(JSON.stringify(uploadIds))
		.all<{ id: string }>();
	return new Set(results.map(({ id }) => id));
}

/**
 * Clears what exports, copies and uploads that were cut off left on the disk of a self-hosted server, and answers how
 * many. R2 does this by itself. Nothing is cleared while the database is restored or half restored, nor for a week after
 * (`mayCleanUp`), because the rows of Drive say which uploads are in use.
 */
export async function clearUnfinishedUploads(env: CloudflareEnv, now = new Date()): Promise<number> {
	const { unfinished } = rawEnvOf(env).BUCKET as unknown as { unfinished?: UnfinishedUploads };
	const abandoned = (await unfinished?.abandoned(now)) ?? [];
	if (!unfinished || !abandoned.length) return 0;
	const database = await databaseState(env);
	if (!mayCleanUp(database, now.getTime())) return 0;
	const named = await namedByDrive(env, abandoned);
	if (!isSameDatabase(database, await databaseState(env))) return 0;
	let cleared = 0;
	for (const uploadId of abandoned) {
		if (named.has(uploadId)) continue;
		try {
			if (await unfinished.remove(uploadId)) cleared++;
		} catch (error) {
			logger.warn("storage.unfinished_upload_not_cleared", { uploadId, error });
		}
	}
	if (cleared) logger.info("storage.unfinished_uploads_cleared", { count: cleared });
	return cleared;
}
