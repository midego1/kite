import { listEmailRoutingRules } from "@/lib/cloudflare-api";
import type { CfEmailRoutingRule } from "@/lib/cloudflare-api.types";
import { getEmailRoutingCatchAll } from "./catch-all-routing";
import type { CatchAllConflict, CatchAllReplacement } from "./catch-all-types";
import {
	catchAllInUse,
	mayReplaceCatchAll,
	routingActions,
	routingActionText,
	rulesBeforeKite,
} from "./catch-all-utils";

/** Thrown when a zone's catch-all sends mail somewhere else and nobody has agreed to replace exactly that. */
export class CatchAllConflictError extends Error {
	readonly code = "CATCH_ALL_CONFLICT";
	constructor(readonly conflict: CatchAllConflict) {
		super(
			`${conflict.zone} already has a catch-all in Cloudflare Email Routing: ${routingActionText(conflict.catchAll)}. Confirm that Kite may replace it.`,
		);
	}
}

/**
 * The zone's catch-all, to be replaced and kept for a rollback. Throws CatchAllConflictError, with what it does now,
 * when it sends mail elsewhere and `replacement` does not cover exactly that. While Email Routing is off (`routingOn`
 * false) it gets no mail, so nothing is asked. One that cannot be read stops the add: nobody could be told what would
 * be replaced, and a rollback could not put it back.
 */
export async function replaceableCatchAll(
	env: CloudflareEnv,
	zone: { id: string; name: string },
	options: { routingOn: boolean; replacement: CatchAllReplacement | undefined },
): Promise<CfEmailRoutingRule | null> {
	const rule = await getEmailRoutingCatchAll(env, zone.id).catch((cause: unknown) => {
		throw new Error(
			`The catch-all of ${zone.name} in Cloudflare Email Routing could not be read, so the domain was not added. Check that the API token has Email Routing Rules: Edit and try again.`,
			{ cause },
		);
	});
	if (!options.routingOn || !catchAllInUse(rule) || mayReplaceCatchAll(rule, options.replacement)) return rule;
	throw new CatchAllConflictError({
		zone: zone.name,
		catchAll: routingActions(rule),
		...rulesBeforeKite(await listEmailRoutingRules(env, zone.id), zone.name),
	});
}
