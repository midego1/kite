import { NextResponse } from "next/server";
import { requireSessionUser } from "@/lib/api/auth";
import { allowListing } from "@/lib/api/listing-limit";
import { canManageDomains } from "@/lib/auth/admin";
import { CloudflareApiError } from "@/lib/cloudflare-api-error";
import { getEnv } from "@/lib/cloudflare";
import { listAvailableZones } from "@/lib/domains/available";
import { isZoneListRefused } from "@/lib/domains/available-utils";
import { domainOwnerId } from "@/lib/domains/owner-utils";
import { createLogger } from "@/lib/logger.mjs";
import { hasCloudflareCredentials } from "@/lib/runtime";

const log = createLogger("domains");

const answer = (body: unknown, status = 200) =>
	NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** The zones on the install's Cloudflare account, each with whether this user can add it. Changes nothing. */
export async function GET(request: Request) {
	const env = getEnv();
	const { user, error } = await requireSessionUser(env, request);
	if (error) return error;
	// The list names every zone of the install's Cloudflare account, so only domain managers may see it.
	if (!canManageDomains(user)) return answer({ error: "You may not manage domains", code: "FORBIDDEN" }, 403);
	if (!hasCloudflareCredentials(env)) return answer({ available: false });
	const allowed = await allowListing(env, `domains-available:${user.id}`, (error) =>
		log.warn("domains.zone_listing_limiter_unavailable", { error }),
	);
	if (!allowed) return answer({ error: "Too many lookups; wait a minute and try again", code: "RATE_LIMITED" }, 429);

	try {
		return answer(await listAvailableZones(env, { userId: user.id, ownerId: domainOwnerId(user) }));
	} catch (error) {
		const refused = isZoneListRefused(error);
		const cloudflare = error instanceof CloudflareApiError ? error : null;
		log.warn("domains.zone_list_failed", {
			error,
			status: cloudflare?.status,
			codes: cloudflare?.errors.map((item) => item.code),
		});
		return refused
			? answer(
					{
						error:
							"Cloudflare refused to list your domains. Check that the API token is valid and has the Zone: Read permission.",
						code: "ZONES_FORBIDDEN",
					},
					502,
				)
			: answer({ error: "Cloudflare could not be reached or did not answer as expected", code: "ZONES_FAILED" }, 502);
	}
}
