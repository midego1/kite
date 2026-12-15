/** The most rows a listing page may ask for with `limit`; without one a page holds `DRIVE_PAGE_SIZE`. */
export const DRIVE_MAX_PAGE_SIZE = 500;

/** The users a Drive change raises: the audience, the share holders of a renamed owner, extras, and that owner. */
export function driveRevisionUsers(
	audience: readonly string[],
	holders: readonly string[],
	extra: readonly string[],
	ownerRenamed?: string,
): string[] {
	const all = [...audience, ...holders, ...extra, ...(ownerRenamed ? [ownerRenamed] : [])];
	return [...new Set(all.filter((id) => typeof id === "string" && id.length > 0))];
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
} & ({ epoch: string; revision: number; nextLinkExpiry: number | null } | { body: string });

/** The text the ETag digests; the hash is taken by the caller (Web Crypto is async). */
export function driveListingTagSource(input: DriveListingTagInput): string {
	const base = ["drive-list-1", input.user, input.query, input.usage.used, input.usage.limit ?? "none"];
	if ("body" in input) return JSON.stringify([...base, "body", input.body]);
	return JSON.stringify([...base, input.epoch, input.revision, input.nextLinkExpiry ?? "none"]);
}

/** A weak ETag (`W/"…"`): equal pages, not equal bytes, which is all a listing promises. */
export function weakEtag(digestHex: string): string {
	return `W/"${digestHex}"`;
}

/**
 * Whether `If-None-Match` names `etag`, by the weak comparison RFC 9110 §13.1.2 prescribes for GET: `*` matches,
 * and a tag matches with or without its `W/` prefix.
 */
export function ifNoneMatchHits(header: string | null, etag: string): boolean {
	if (!header) return false;
	const opaque = (tag: string) => tag.trim().replace(/^W\//, "");
	const wanted = opaque(etag);
	return header.split(",").some((tag) => {
		const value = tag.trim();
		return value === "*" || opaque(value) === wanted;
	});
}
