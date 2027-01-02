import { randomUUID } from "node:crypto";
import { lstat, opendir, realpath, unlink } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { databaseState } from "@/lib/backups/restore-job-store";
import { mayCleanUp } from "@/lib/backups/restore-job-utils";
import { rawEnvOf } from "@/lib/storage";
import { createLogger } from "../../src/lib/logger.mjs";
import { isGone, Looks } from "./unfinished-uploads";

const logger = createLogger("half-written-files");

/** As `begin` names them, behind the name of the file they were to become. */
const HALF_WRITTEN = /.\.[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.partial$/;
/**
 * The folder of an attachment as older releases kept it, `attachments/<message>/<id>/<name>`, and of its copy in a backup.
 * The name there is the sender's own and may look like ours, so nothing in it is taken for left over.
 */
const NAMED_BY_SENDERS = /(?:^|\/)attachments\/[^/]+\/[^/]+$/;
/** Names read at once: a folder of a million mails is never in memory as a whole. */
const NAMES_AT_ONCE = 1024;

/**
 * The files that `FileBucket` writes beside their target until they are whole. One that a stopped process left has no
 * use: nothing goes on with it. It is in no list, so it is in no backup and no size that Kite shows; it only takes room.
 */
export class HalfWrittenFiles {
	/** Those this process is writing, however long that takes. */
	private readonly writing = new Set<string>();
	/** Old ones the last walk came by. */
	private found = new Set<string>();
	private readonly looks: Looks;
	private isWalking = false;

	/** `skipped` is a folder in `root` that is not looked in; `elapsed` as in `Looks`. */
	constructor(
		private readonly root: string,
		private readonly skipped: string,
		elapsed: () => number = () => performance.now(),
	) {
		this.looks = new Looks(elapsed);
	}

	/** Where to write what becomes `path`. Whoever asks says when that is over (`end`). */
	begin(path: string): string {
		const temporary = `${path}.${randomUUID()}.partial`;
		this.writing.add(temporary);
		return temporary;
	}

	end(temporary: string) {
		this.writing.delete(temporary);
	}

	/**
	 * When it was last written, or null when it is not ours to clear: no file, reached through a link, or an object whose
	 * own name looks like this, which has its description beside it.
	 */
	private async writtenAt(path: string): Promise<number | null> {
		if (this.writing.has(path)) return null;
		const info = await lstat(path);
		if (!info.isFile()) return null;
		const folder = dirname(path);
		const within = relative(this.root, folder);
		if (NAMED_BY_SENDERS.test(within.split(sep).join("/"))) return null;
		if ((await realpath(folder)) !== join(await realpath(this.root), within)) return null;
		const described = await lstat(`${path}.meta.json`).then(
			() => true,
			(error) => !isGone(error),
		);
		return described ? null : info.mtimeMs;
	}

	/** Goes through all folders once, by the names in them. Only what is named as ours is looked at itself. */
	async find(now: Date): Promise<void> {
		if (this.isWalking) return;
		this.isWalking = true;
		try {
			const found = new Set<string>();
			let unreadable = 0;
			const walk = async (folder: string) => {
				try {
					for await (const entry of await opendir(folder, { bufferSize: NAMES_AT_ONCE })) {
						const path = join(folder, entry.name);
						// A link is neither.
						if (entry.isDirectory()) {
							if (folder !== this.root || entry.name !== this.skipped) await walk(path);
						} else if (entry.isFile() && HALF_WRITTEN.test(entry.name)) {
							const at = await this.writtenAt(path).catch(() => null);
							if (at !== null && this.looks.isOld(at, now)) found.add(path);
						}
					}
				} catch (error) {
					if (!isGone(error)) unreadable++;
				}
			};
			await walk(this.root);
			this.looks.keepOnly(found);
			this.found = found;
			if (unreadable) logger.warn("storage.half_written_unreadable", { folders: unreadable });
		} finally {
			this.isWalking = false;
		}
	}

	hasFound() {
		return this.found.size > 0;
	}

	/** Removes those found that are left over, as `Looks` says. One that cannot be removed waits for the next walk. */
	async clear(now: Date): Promise<number> {
		let cleared = 0;
		for (const path of [...this.found]) {
			try {
				const at = await this.writtenAt(path);
				if (at === null) this.found.delete(path);
				else if (this.looks.isLeft(path, at, now)) {
					this.found.delete(path);
					await unlink(path);
					cleared++;
				}
			} catch (error) {
				this.found.delete(path);
				if (!isGone(error)) logger.warn("storage.half_written_not_cleared", { error });
			}
		}
		return cleared;
	}
}

const halfWrittenOf = (env: CloudflareEnv) =>
	(rawEnvOf(env).BUCKET as unknown as { halfWritten?: HalfWrittenFiles }).halfWritten;

/** Once a day, on a self-hosted server: looks where writing was cut off. */
export async function findHalfWrittenFiles(env: CloudflareEnv, now = new Date()): Promise<void> {
	await halfWrittenOf(env)?.find(now);
}

/**
 * Clears what that found, and answers how many. As with unfinished uploads, nothing goes while the database is restored
 * or half restored, nor for a week after.
 */
export async function clearHalfWrittenFiles(env: CloudflareEnv, now = new Date()): Promise<number> {
	const files = halfWrittenOf(env);
	if (!files?.hasFound() || !mayCleanUp(await databaseState(env), now.getTime())) return 0;
	const cleared = await files.clear(now);
	if (cleared) logger.info("storage.half_written_cleared", { count: cleared });
	return cleared;
}
