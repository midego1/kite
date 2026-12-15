/** The most rows a listing page may ask for with `limit`; without one a page holds `DRIVE_PAGE_SIZE`. */
export const DRIVE_MAX_PAGE_SIZE = 500;

/** The distinct user ids in the given lists, in order of first appearance; empty or non-string values are dropped. */
export function driveRevisionUsers(...lists: readonly (readonly unknown[])[]): string[] {
	const all = lists.flat().filter((id): id is string => typeof id === "string" && id.length > 0);
	return [...new Set(all)];
}

/**
 * The page size a listing asks for: `DRIVE_PAGE_SIZE` without `limit`, else a whole number from 1 to
 * `DRIVE_MAX_PAGE_SIZE`; null for anything else, which the route answers with 400.
 */
export function parseDriveLimit(value: string | null, fallback: number): number | null {
	if (value === null || value === "") return fallback;
	if (!/^\d{1,4}$/.test(value)) return null;
	const limit = Number(value);
	return limit >= 1 && limit <= DRIVE_MAX_PAGE_SIZE ? limit : null;
}

/** What a listing's ETag is a digest of: everything its answer depends on that a revision does not count. */
export type DriveListingTagInput = {
	/** The request's query string, so each view, folder, filter, cursor and page size has its own tag. */
	query: string;
	user: string;
	usage: { used: number; limit: number | null };
} & ({ epoch: string; revision: number; nextLinkExpiry: number | null; hour: number } | { body: string });

/** How long a tag over the revision lives at most: a raise that never happened (see `bumpDriveRevisions`) heals. */
export const DRIVE_TAG_HOUR_MS = 3_600_000;

/** The text the ETag digests; the hash is taken by the caller (Web Crypto is async). */
export function driveListingTagSource(input: DriveListingTagInput): string {
	const base = ["drive-list-1", input.user, input.query, input.usage.used, input.usage.limit ?? "none"];
	if ("body" in input) return JSON.stringify([...base, "body", input.body]);
	return JSON.stringify([...base, input.epoch, input.revision, input.nextLinkExpiry ?? "none", input.hour]);
}

/** A weak ETag (`W/"…"`): equal pages, not equal bytes, which is all a listing promises. */
export function weakEtag(digestHex: string): string {
	return `W/"${digestHex}"`;
}

/** An `If-None-Match` field (RFC 9110 §13.1.2): `*` alone, or the opaque tags it lists, `W/` dropped. */
export function parseIfNoneMatch(header: string | null): { any: boolean; tags: string[] } {
	const value = header?.trim() ?? "";
	if (value === "*") return { any: true, tags: [] };
	// An opaque tag is a quoted string without quotes inside, and may hold commas, so it is read whole, never split.
	return { any: false, tags: [...value.matchAll(/(?:W\/)?("[^"]*")/g)].map((match) => match[1]!) };
}

/**
 * Whether `If-None-Match` names `etag`, by the weak comparison RFC 9110 §13.1.2 prescribes for GET: a tag matches with
 * or without its `W/` prefix. `*` is not answered here: it matches only when the page exists, which the caller
 * learns by listing it.
 */
export function ifNoneMatchHits(header: string | null, etag: string): boolean {
	const wanted = etag.replace(/^W\//, "");
	return parseIfNoneMatch(header).tags.includes(wanted);
}
