import type { CloudflareZoneView } from "@/lib/domains/available-types";

/** More rows than this get a search field. */
export const ZONE_SEARCH_FROM = 8;
/** Rows drawn at first, and with each "Show more": an account can hold hundreds of zones. */
export const ZONE_ROWS_STEP = 50;

const ORDER = { available: 0, pending: 1, unavailable: 2, added: 3 };

/** The zones that are not in Kite, the ones that can be added first; each group keeps the order by name. */
export function zonesNotAdded(zones: CloudflareZoneView[]): CloudflareZoneView[] {
	return zones.filter((zone) => zone.state !== "added").sort((a, b) => ORDER[a.state] - ORDER[b.state]);
}

/** Zones whose name, or a subdomain of theirs that is in Kite, holds the words typed. */
export function searchZones(zones: CloudflareZoneView[], query: string): CloudflareZoneView[] {
	const wanted = query.trim().toLowerCase();
	if (!wanted) return zones;
	return zones.filter((zone) => [zone.name, ...zone.subdomains].some((name) => name.toLowerCase().includes(wanted)));
}

/** The line under a zone's name: why it cannot be added, or which part of it is in Kite. */
export function zoneNote(zone: CloudflareZoneView): string | null {
	if (zone.state === "pending") return "Not active in Cloudflare yet";
	if (zone.state === "unavailable") return "In use by another Kite account";
	if (zone.subdomains.length === 0) return null;
	return `Already in Kite: ${zone.subdomains.join(", ")}`;
}
