/**
 * Reading one `cid:` URL (RFC 2392). The reader in the browser and `cid-reference-utils.ts` share these rules; they
 * are in a file of their own so the browser does not download a tokenizer for them.
 */
const PERCENT_RUN = /(?:%[0-9a-f]{2})+/gi;

function percentDecoded(run: string): string {
	try {
		return decodeURIComponent(run);
	} catch {
		return run;
	}
}

// Browsers ignore spaces around a URL and tabs and line breaks inside it.
const asRead = (value: string) => value.trim().replace(/[\t\n\r]/g, "");

/**
 * The Content-IDs, without angle brackets, a `cid:` URL can mean: as written, then percent-decoded when that differs.
 * Empty for any other URL. Entities are the caller's to decode, as an HTML parser does.
 */
export function cidUrlIds(value: string): string[] {
	const url = asRead(value);
	// The scheme is in any case.
	if (url.slice(0, 4).toLowerCase() !== "cid:") return [];
	const id = url.slice(4);
	const decoded = id.replace(PERCENT_RUN, percentDecoded);
	return decoded === id ? [id] : [id, decoded];
}

/** What an address does not hold as it is: white space, control characters, quotes and angle brackets. */
const NOT_IN_AN_ADDRESS = /[\s\p{Cc}"'<>]/gu;
/** A run of percent-encoded bytes, or a `%` that starts none. */
const PERCENT = /(?:%[0-9a-f]{2})+|%/gi;

// `encodeURIComponent` leaves an apostrophe as it is.
const spelledOut = (mark: string) => encodeURIComponent(mark).replaceAll("'", "%27");

/**
 * A `cid:` URL as an address, which the sanitizer of outgoing mail keeps: read as `cidUrlIds` reads it, with what no
 * address holds percent-encoded. It names the same file, and one that is an address already comes back unchanged.
 * Null for any other URL, and for a `cid:` that names nothing.
 */
export function cidAddress(value: string): string | null {
	if (!cidUrlIds(value)[0]) return null;
	const url = asRead(value);
	// A `%` that encodes nothing is spelled out with the rest, or it would spoil the decoding of what follows it.
	const escaped =
		url.search(NOT_IN_AN_ADDRESS) < 0
			? url
			: url.replace(PERCENT, (run) => (percentDecoded(run) === run ? run.replaceAll("%", "%25") : run));
	return escaped.replace(NOT_IN_AN_ADDRESS, spelledOut);
}
