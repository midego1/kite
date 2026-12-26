import { foundOrGone } from "@/lib/storage/out-of-reach";
import type { BackupSource } from "./restore-types";

/** Reading a backup file failed, or its storage is out of reach: the file may be there, and reading it again may work. */
export class BackupUnreadableError extends Error {}

/** `bucketBackupSource` for a backup in storage, telling a file that is gone from one that cannot be read right now. */
export function storedBackupSource(env: CloudflareEnv, key: string, pageSize?: number): Promise<BackupSource> {
	return bucketBackupSource(env.BUCKET, key, pageSize, async (read) => {
		try {
			return await foundOrGone(env, key, read);
		} catch (error) {
			throw new BackupUnreadableError(error instanceof Error ? error.message : "The backup file could not be read", {
				cause: error,
			});
		}
	});
}

/**
 * A backup object read by byte range, so restoring never loads the whole file:
 * R2, S3 stores behind the storage router and the self-hosted file bucket all
 * serve ranged gets.
 */
async function bucketBackupSource(
	bucket: R2Bucket,
	key: string,
	pageSize: number | undefined,
	look: <T>(read: () => Promise<T | null>) => Promise<T | null>,
): Promise<BackupSource> {
	const head = await look(() => bucket.head(key));
	if (!head) throw new Error("The backup file could not be found in storage");
	return {
		size: head.size,
		pageSize,
		async read(offset, length) {
			const bytes = await look(async () => {
				const object = await bucket.get(key, { range: { offset, length } });
				return object && "arrayBuffer" in object ? new Uint8Array(await object.arrayBuffer()) : null;
			});
			if (!bytes) throw new Error("The backup file could not be read from storage");
			return bytes;
		},
	};
}
