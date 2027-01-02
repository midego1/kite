import { getDb } from "@/db";
import { domains } from "@/db/schema";
import { listZones, ZONE_LIST_LIMIT } from "@/lib/cloudflare-api";
import { hasCloudflareCredentials } from "@/lib/runtime";
import type { AvailableZonesResponse, ZoneViewer } from "./available-types";
import { zoneViews } from "./available-utils";

/** The whole list, every page of it, gets this long. */
const ZONE_LIST_TIMEOUT_MS = 20_000;

/** The Cloudflare account's zones and what the viewer can do with each. Without credentials nothing is asked. */
export async function listAvailableZones(env: CloudflareEnv, viewer: ZoneViewer): Promise<AvailableZonesResponse> {
	if (!hasCloudflareCredentials(env)) return { available: false };
	const zones = await listZones(env, AbortSignal.timeout(ZONE_LIST_TIMEOUT_MS));
	// Every account's domains, because one of another account makes a zone unavailable; an install has few.
	const known = await getDb(env)
		.select({ hostname: domains.hostname, zoneId: domains.zoneId, userId: domains.userId })
		.from(domains);
	return { available: true, zones: zoneViews(zones, known, viewer), truncated: zones.length >= ZONE_LIST_LIMIT };
}
