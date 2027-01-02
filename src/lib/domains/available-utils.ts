import type { CfZone } from "@/lib/cloudflare-api.types";
import { CloudflareApiError } from "@/lib/cloudflare-api-error";
import type { CloudflareZoneView, KnownDomain, ZoneViewer } from "./available-types";
import { isRelatedHostname } from "./ownership-utils";

/**
 * One zone as the viewer sees it, by the rules an add is held to (`addDomainForUser`): a zone another account uses,
 * or that holds a parent or subdomain of theirs, cannot be added, and the answer does not say which or whose.
 */
function zoneView(zone: CfZone, known: KnownDomain[], viewer: ZoneViewer): CloudflareZoneView {
	const name = zone.name.toLowerCase();
	const view = { id: zone.id, name: zone.name, subdomains: [] };
	const visible = known.filter((domain) => domain.userId === viewer.userId || domain.userId === viewer.ownerId);
	if (visible.some((domain) => domain.hostname.toLowerCase() === name)) return { ...view, state: "added" };
	const claimed = known.some(
		(domain) =>
			domain.userId !== viewer.userId && (domain.zoneId === zone.id || isRelatedHostname(name, domain.hostname)),
	);
	if (claimed) return { ...view, state: "unavailable" };
	if (zone.status !== "active") return { ...view, state: "pending" };
	const subdomains = visible
		.map((domain) => domain.hostname)
		.filter((hostname) => hostname.toLowerCase().endsWith(`.${name}`))
		.sort();
	return { ...view, state: "available", subdomains };
}

/** The account's zones by name, each with what the viewer can do with it. */
export function zoneViews(zones: CfZone[], known: KnownDomain[], viewer: ZoneViewer): CloudflareZoneView[] {
	return zones
		.map((zone) => zoneView(zone, known, viewer))
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Cloudflare's codes for credentials that are wrong or lack a permission. */
const REFUSED_CODES = [6003, 9106, 9109, 10000, 10001];

/** Whether Cloudflare answered that these credentials may not list zones, rather than being slow or down. */
export function isZoneListRefused(error: unknown): boolean {
	if (!(error instanceof CloudflareApiError)) return false;
	return (
		error.status === 401 ||
		error.status === 403 ||
		error.errors.some((item) => item.code !== undefined && REFUSED_CODES.includes(item.code))
	);
}
