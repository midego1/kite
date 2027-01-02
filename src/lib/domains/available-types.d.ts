/**
 * `available`: can be added. `added`: already a domain in Kite. `pending`: not active in Cloudflare yet.
 * `unavailable`: another account on this install uses the zone, or a name above or below it.
 */
export type CloudflareZoneState = "available" | "added" | "pending" | "unavailable";

export type CloudflareZoneView = {
	id: string;
	name: string;
	state: CloudflareZoneState;
	/** The viewer's own domains below an available zone, which is then still free itself. */
	subdomains: string[];
};

/** Who asks: whose domains they see (`domainOwnerId`), and as whom they would add one. */
export type ZoneViewer = { userId: string; ownerId: string };

export type KnownDomain = { hostname: string; zoneId: string; userId: string };

/** `GET /api/domains/available`. */
export type AvailableZonesResponse =
	{ available: false } | { available: true; zones: CloudflareZoneView[]; truncated: boolean };
