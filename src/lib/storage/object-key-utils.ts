/**
 * Refuse an object key with a `.` or `..` segment. R2 treats keys as opaque strings, but the
 * file bucket joins them into a path and the S3 client into a URL, and both resolve such
 * segments, so the key would name a different object (adapted from Mailflare 26c461ca).
 */
export function assertPlainObjectKey(key: string): void {
	// One regex and no callback, so every test bundle reports this as one function with one branch.
	if (/(?:^|\/)\.{1,2}(?:\/|$)/.test(key)) throw new Error("Object key has a . or .. segment");
}
