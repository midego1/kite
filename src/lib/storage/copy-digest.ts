import { createHash } from "node:crypto";
import { DEFAULT_STORE_ID } from "./config-utils";
import { withinTime } from "./time-limit-utils";
import { currentProgress } from "./progress";
import type { ObjectStore } from "./types";

/**
 * What was sent could not be confirmed to be what the source holds, or what the target holds now. The copy, with this
 * `etag`, is still there. `unread`: the side in doubt could not be read again, so nothing shows that it is wrong.
 */
export class CopyMismatchError extends Error {
	constructor(
		readonly etag: string,
		readonly unread: boolean,
	) {
		super("The copy's ETag does not match the source; the target store may have altered the bytes");
	}
}

export type Digest = { md5: string; sha256: string };

/** How long a read may stand still before the file counts as not read. */
const STALLED_MS = 30_000;

/** Passes a readable stream through while hashing its bytes as MD5 and SHA-256. */
export function digestBody(body: ReadableStream<Uint8Array>): {
	body: ReadableStream<Uint8Array>;
	digest: () => Digest;
} {
	const md5 = createHash("md5");
	const sha256 = createHash("sha256");
	return {
		body: body.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					md5.update(chunk);
					sha256.update(chunk);
					controller.enqueue(chunk);
				},
			}),
		),
		digest: () => ({ md5: md5.digest("hex"), sha256: sha256.digest("hex") }),
	};
}

/** The hex MD5 a store reports for an object, when it reports a real checksum. */
function storedMd5(checksums: { md5?: ArrayBuffer } | undefined): string | null {
	return checksums?.md5 ? Buffer.from(checksums.md5).toString("hex") : null;
}

/**
 * Whether `etag` is shaped like a real single-part content MD5 (32 hex characters): an MD5 is always exactly
 * this shape, so this reliably catches a multipart ETag (`<hash>-<parts>`, which also encodes the part
 * boundaries used to make it, not just the bytes). It does not reliably catch SSE-KMS or SSE-C server-side
 * encryption on real AWS (round-5 review, `L3b`): those ETags are documented as not being a hash of the object
 * data, but are still 32 hex characters, the same shape a real MD5 has, so there is no way to tell them apart
 * by shape alone. A mismatch is a reason to read both sides back, never proof of damage by itself.
 */
export function looksLikeContentMd5Etag(etag: string): boolean {
	return /^[0-9a-f]{32}$/i.test(etag);
}

/**
 * Which side of a copy needs another look: one whose store tells a checksum that is not that of the bytes sent, or,
 * between two non-default stores, whose ETags differ. That proves nothing by itself. `source`: the bytes may have been
 * read wrong, or its ETag says nothing of them. `target`: they may have been stored wrong, or the same.
 */
function copyDoubts(
	sent: Digest,
	head: { checksums?: { md5?: ArrayBuffer }; etag?: string },
	written: { checksums?: { md5?: ArrayBuffer }; etag?: string } | null,
	sourceId: string,
	targetId: string,
): { source: boolean; target: boolean } {
	const comparable =
		sourceId !== DEFAULT_STORE_ID && targetId !== DEFAULT_STORE_ID && looksLikeContentMd5Etag(head.etag ?? "");
	const told = storedMd5(head.checksums) ?? (comparable ? head.etag!.toLowerCase() : null);
	const stored = storedMd5(written?.checksums);
	return {
		source: !!told && told !== sent.md5,
		target: (!!stored && stored !== sent.md5) || (comparable && !!written?.etag && written.etag !== head.etag),
	};
}

/**
 * Reads a side of a copy again when there is a doubt about it, and throws `CopyMismatchError` unless it holds the
 * bytes that were sent. A source that gives other bytes the second time was read wrong once, so the copy may hold
 * what never was the file, however well it was stored.
 */
export async function confirmCopy(
	sent: Digest,
	source: { store: ObjectStore; head: R2Object; key: string },
	target: { store: ObjectStore; written: R2Object | null; key: string },
): Promise<void> {
	const { head } = source;
	const doubts = copyDoubts(sent, head, target.written, source.store.id, target.store.id);
	const confirm = async (side: { store: ObjectStore; head?: R2Object }, key: string) => {
		const held = await digestOf(side, key);
		if (held?.sha256 !== sent.sha256) throw new CopyMismatchError(target.written?.etag ?? "", !held);
	};
	if (doubts.source) await confirm({ store: source.store, head }, source.key);
	if (doubts.target) await confirm({ store: target.store }, target.key);
}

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
	const progress = currentProgress();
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
			progress?.signal.throwIfAborted();
			progress?.moved();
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
