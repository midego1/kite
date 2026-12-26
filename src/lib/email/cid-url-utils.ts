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

/**
 * The Content-IDs, without angle brackets, a `cid:` URL can mean: as written, then percent-decoded when that differs.
 * Empty for any other URL. Entities are the caller's to decode, as an HTML parser does.
 */
export function cidUrlIds(value: string): string[] {
	// Browsers ignore spaces around a URL and tabs and line breaks inside it; the scheme is in any case.
	const url = value.trim().replace(/[\t\n\r]/g, "");
	if (url.slice(0, 4).toLowerCase() !== "cid:") return [];
	const id = url.slice(4);
	const decoded = id.replace(PERCENT_RUN, percentDecoded);
	return decoded === id ? [id] : [id, decoded];
}
