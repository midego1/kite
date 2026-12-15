/**
 * Whether two hostnames are the same domain or one is a subdomain of the other. A parent and its subdomain share a
 * Cloudflare zone and its DNS (also on the "manual" zone, which a zone id comparison cannot see), so both must
 * belong to the same account (adapted from Mailflare 1b3369a6, GHSA-wq38-466q-qhw7).
 */
export function isRelatedHostname(hostname: string, other: string): boolean {
	const a = hostname.toLowerCase();
	const b = other.toLowerCase();
	return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

export const RELATED_DOMAIN_MESSAGE = "A parent domain or subdomain is already registered to another account";
