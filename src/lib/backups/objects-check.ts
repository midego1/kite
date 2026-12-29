import { createHash } from "node:crypto";
import { withinTime } from "@/lib/storage/time-limit-utils";
import type { ObjectStore } from "@/lib/storage/types";

/** Whether a copy in a backup holds the bytes of the mail file it is named after, by its content alone. */

export type FoundObject = { store: ObjectStore; head: R2Object };

/** On every copy whose source told the MD5 of its content; a copy can then be checked without the original. */
const CHECKSUM_METADATA = "kite-md5";
/** S3 takes 2 KB of metadata at most, names and prefixes included; a file that is near it keeps the room it has. */
const MAX_METADATA_LENGTH = 1500;

type Described = Pick<R2Object, "size" | "etag" | "customMetadata" | "checksums">;

/** Only a real checksum: a store that has none for an object (an upload in parts, one encrypted with KMS) tells none. */
export function contentMd5(head: Described): string | null {
	const md5 = head.checksums?.md5;
	return md5 ? Buffer.from(md5).toString("hex") : null;
}

/** What the copy's own source said of its content; null for a copy from before this, or a store that drops it. */
export function statedMd5(head: Described): string | null {
	const stated = head.customMetadata?.[CHECKSUM_METADATA];
	return stated && /^[0-9a-f]{32}$/.test(stated) ? stated : null;
}

function describedAs(head: R2Object, customMetadata: Record<string, string> | undefined): R2Object {
	return { size: head.size, etag: head.etag, httpMetadata: head.httpMetadata, customMetadata } as R2Object;
}

/** The original as its copy in a backup is described: with its checksum. */
export function forBackup(head: R2Object): R2Object {
	const { [CHECKSUM_METADATA]: _old, ...metadata } = head.customMetadata ?? {};
	const md5 = contentMd5(head);
	const withChecksum = { ...metadata, ...(md5 ? { [CHECKSUM_METADATA]: md5 } : {}) };
	// As an S3 store counts it: percent-encoded, so a file name in another script is up to nine times as long.
	const length = encodeURIComponent(Object.entries(withChecksum).flat().join(" ")).length;
	const fits = length <= MAX_METADATA_LENGTH;
	return describedAs(head, fits ? withChecksum : metadata);
}

/** The copy as the file it is put back as: as it was. */
export function forMail(head: R2Object): R2Object {
	const { [CHECKSUM_METADATA]: _checksum, ...metadata } = head.customMetadata ?? {};
	return describedAs(head, metadata);
}

/** How long a read may stand still before the file counts as not read. */
const STALLED_MS = 30_000;

type Digest = { md5: string; sha256: string };

/**
 * What an object holds; null when it could not be read to its end, whatever the reason. With a `head`, also when it
 * has another size by now.
 */
export async function digestOf(
	{ store, head }: { store: ObjectStore; head?: R2Object },
	key: string,
): Promise<Digest | null> {
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
	let asked: ReturnType<typeof store.bucket.get> | undefined;
	try {
		const object = await withinTime(STALLED_MS, () => (asked = store.bucket.get(key)));
		if (!object?.body) return null;
		reader = (object.body as ReadableStream<Uint8Array>).getReader();
		const open = reader;
		const md5 = createHash("md5");
		const sha256 = createHash("sha256");
		let read = 0;
		for (;;) {
			const { done, value } = await withinTime(STALLED_MS, () => open.read());
			if (done) break;
			read += value.byteLength;
			md5.update(value);
			sha256.update(value);
		}
		// A connection that breaks off can look like the end of the file.
		if (read !== object.size || (head && object.size !== head.size)) return null;
		return { md5: md5.digest("hex"), sha256: sha256.digest("hex") };
	} catch {
		return null;
	} finally {
		// Not awaited: a read that stands still may never let go.
		if (reader) reader.cancel().catch(() => undefined);
		// It may still come after its time, and would keep its connection open.
		else asked?.then((late) => late?.body?.cancel()).catch(() => undefined);
	}
}

/** Whether the copy holds what its source said of its content. No is "not known", never "wrong". */
export async function isProven(copy: FoundObject, copyKey: string): Promise<boolean> {
	const stated = statedMd5(copy.head);
	return !!stated && (await digestOf(copy, copyKey))?.md5 === stated;
}

/** Both stores tell the MD5 as the version of the object itself, so no byte has to be read. */
function sameByEtag(one: R2Object, other: R2Object): boolean {
	const md5 = contentMd5(one);
	return !!md5 && md5 === contentMd5(other) && [one, other].every((head) => head.etag.toLowerCase() === md5);
}

/**
 * `same`: the bytes of the original. `changed`: what the original held when it was copied, and it holds something else
 * now. `bad`: the copy is certain to be the wrong one, so it may be written over. `unknown`: anything else, also when
 * both were read and differ: without a checksum on the copy nobody can tell which of the two is right.
 */
export type Verdict = "same" | "changed" | "bad" | "unknown";

/**
 * Compares a copy with its original, by content. It reads both, unless their stores tell a checksum of each. `recorded`
 * is the size the list of the backup gives the file: when the original still has it and the copy does not, the copy is
 * torn. A copy that contradicts its own checksum is bad only while the original matches that checksum. `refused` says
 * that this very copy was made from this very original and was seen to differ from it (`refusalOf`).
 */
export async function judgeCopy(
	source: FoundObject,
	key: string,
	copy: FoundObject,
	copyKey: string,
	{ recorded, refused = false }: { recorded?: number | null; refused?: boolean } = {},
): Promise<Verdict> {
	const sameSize = source.head.size === copy.head.size;
	if (sameSize && sameByEtag(source.head, copy.head)) return "same";
	const stated = statedMd5(copy.head);
	const held = await digestOf(copy, copyKey);
	const proven = !!held && held.md5 === stated;
	if (!sameSize) {
		if (proven) return "changed";
		if (refused || source.head.size === recorded) return "bad";
	}
	const original = held && (sameSize || stated) ? await digestOf(source, key) : null;
	if (!original) return proven ? "same" : "unknown";
	if (original.sha256 === held!.sha256) return "same";
	if (proven) return "changed";
	return refused || original.md5 === stated ? "bad" : "unknown";
}
