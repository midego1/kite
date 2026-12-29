import { createHash } from "node:crypto";

/** The target store answered another ETag than the source has. The copy, with this `etag`, is still there. */
export class CopyMismatchError extends Error {
	constructor(readonly etag: string) {
		super("The copy's ETag does not match the source; the target store may have altered the bytes");
	}
}

/** Passes a readable stream through while hashing its bytes as MD5. */
export function md5Body(body: ReadableStream<Uint8Array>): { body: ReadableStream<Uint8Array>; digest: () => string } {
	const hash = createHash("md5");
	return {
		body: body.pipeThrough(
			new TransformStream<Uint8Array, Uint8Array>({
				transform(chunk, controller) {
					hash.update(chunk);
					controller.enqueue(chunk);
				},
			}),
		),
		digest: () => hash.digest("hex"),
	};
}

/** The hex MD5 a store reports for an object, when it reports a real checksum. */
function storedMd5(checksums: { md5?: ArrayBuffer } | undefined): string | null {
	return checksums?.md5 ? Buffer.from(checksums.md5).toString("hex") : null;
}

/** Checks the bytes written against the store's own checksum and what the source said. */
export function checkWrittenMd5(
	written: { checksums?: { md5?: ArrayBuffer }; etag?: string } | null,
	sentMd5: string,
	head: { checksums?: { md5?: ArrayBuffer } },
	expectedMd5?: string,
): void {
	const stored = storedMd5(written?.checksums);
	if (stored && stored !== sentMd5) throw new CopyMismatchError(written?.etag ?? "");
	const expected = expectedMd5 ?? storedMd5(head.checksums);
	if (expected && expected.toLowerCase() !== sentMd5) throw new CopyMismatchError(written?.etag ?? "");
}
