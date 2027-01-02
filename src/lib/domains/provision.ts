import { enableEmailRouting, findZoneByHostname, getEmailRoutingSettings } from "@/lib/cloudflare-api";
import { isCloudflareApiErrorCode } from "@/lib/cloudflare-api-error";
import { replaceableCatchAll } from "@/lib/domains/catch-all-conflict";
import { ensureEmailRoutingCatchAllToWorker } from "@/lib/domains/catch-all-routing";
import type { CatchAllReplacement } from "@/lib/domains/catch-all-types";
import { isZoneApex } from "@/lib/domains/utils";
import { hasCloudflareCredentials, isNodeRuntime } from "@/lib/runtime";
import type { DomainProvisioningChanges, DomainProvisioningResult } from "@/lib/domains/types";
import { cloudflareMxIds, deleteMxRecords, replaceableMxRecords } from "@/lib/domains/mx-records";
import type { MxReplacement } from "@/lib/domains/mx-conflict-types";
import { rollbackDomainProvisioning, withLostRouting } from "@/lib/domains/rollback";
import { ensureSendingSubdomain } from "@/lib/domains/sending-subdomain";

/** Node/Docker has no Email Worker; a catch-all PUT to one 404s (CF 2016). */
export function shouldBindEmailCatchAllToWorker(env?: Pick<CloudflareEnv, "KITE_RUNTIME">): boolean {
	return !isNodeRuntime(env);
}

/**
 * Zone id recorded for domains the app does not manage on Cloudflare (a
 * self-hosted install without API credentials). Every Cloudflare call that
 * receives it is a no-op, and the DNS page shows records to set by hand.
 */
export const MANUAL_ZONE_ID = "manual";

export function isManualZone(zoneId: string | null | undefined): boolean {
	return zoneId === MANUAL_ZONE_ID;
}

export async function provisionDomainOnCloudflare(
	env: CloudflareEnv,
	hostname: string,
	options: {
		enableRouting?: boolean;
		enableSending?: boolean;
		replaceMxRecords?: MxReplacement;
		replaceCatchAll?: CatchAllReplacement;
	} = {},
): Promise<DomainProvisioningResult> {
	const normalized = hostname.toLowerCase().trim();
	if (!hasCloudflareCredentials(env)) {
		// Nothing to provision: the operator points MX at this server themselves.
		return {
			hostname: normalized,
			zone: { id: MANUAL_ZONE_ID, name: normalized },
			// Mail arrives whenever MX points at this server, so the domain is live at once.
			routingEnabled: options.enableRouting ?? true,
			sendingRequested: options.enableSending ?? true,
			sendingEnabled: false,
			sendingSubdomainTag: null,
			routingStatus: "manual",
			changes: {
				zoneId: MANUAL_ZONE_ID,
				enabledEmailRouting: false,
				createdSendingSubdomainTag: null,
				routingMx: null,
				replacedCatchAll: false,
				previousCatchAll: null,
				createdAddressRules: [],
				deletedMxRecords: [],
			},
		};
	}
	const zone = await findZoneByHostname(env, normalized);
	if (!zone) {
		throw new Error(`Zone not found for "${normalized}". The domain must use Cloudflare DNS on this account.`);
	}

	const { enableRouting = true, enableSending = true } = options;

	let routingEnabled = false;
	let sendingEnabled = false;
	let sendingSubdomainTag: string | null = null;
	let routingStatus: string | undefined;
	const changes: DomainProvisioningChanges = {
		zoneId: zone.id,
		enabledEmailRouting: false,
		createdSendingSubdomainTag: null,
		routingMx: null,
		replacedCatchAll: false,
		previousCatchAll: null,
		createdAddressRules: [],
		deletedMxRecords: [],
	};
	// Cloudflare has a catch-all for the zone's own name only. A subdomain gets its mail through the rule Kite makes for
	// each address, so adding one leaves the main domain's catch-all alone.
	const isApex = isZoneApex(normalized, zone.name);
	const catchAllMatters = isApex && shouldBindEmailCatchAllToWorker(env);

	try {
		if (enableRouting) {
			// Asked before anything is changed, and not left to Cloudflare's own refusal, which names no records.
			const replacedMx = await replaceableMxRecords(env, zone.id, normalized, options.replaceMxRecords);

			// Record the zone's prior state before changing it: rolling back must only
			// undo what this call did, never Email Routing the account already had.
			// If the state cannot be read, assume it was already on — leaving an orphan
			// behind is far cheaper than disabling a zone someone else's mail depends on.
			let routingWasEnabled = true;
			try {
				const settings = await getEmailRoutingSettings(env, zone.id);
				routingWasEnabled = settings.enabled === true;
			} catch {
				// Keep the fail-safe default.
			}
			// The catch-all is a singleton and the PUT below overwrites it, so one in use is asked about here, before
			// anything is changed.
			const readCatchAll = () =>
				replaceableCatchAll(env, zone, {
					routingOn: routingWasEnabled,
					replacement: options.replaceCatchAll,
				});
			// While Email Routing is off it gets no mail, and a zone that never had it may have none to read yet.
			if (catchAllMatters && routingWasEnabled) await readCatchAll();

			changes.routingMx = { hostname: normalized, before: await cloudflareMxIds(env, zone.id, normalized) };
			const routingName = isApex ? undefined : normalized;
			// Only the records that were confirmed: one added since then makes Cloudflare refuse, and is asked about.
			await deleteMxRecords(env, zone.id, replacedMx, changes.deletedMxRecords);
			// Noted first: when its answer is lost, it may be on.
			changes.enabledEmailRouting = !routingWasEnabled;
			const routing = await enableEmailRouting(env, zone.id, routingName).catch(async (error: unknown) => {
				if (isCloudflareApiErrorCode(error, 2008)) await replaceableMxRecords(env, zone.id, normalized, undefined);
				throw error;
			});
			routingEnabled = routing.enabled ?? true;
			routingStatus = routing.status;
			if (isApex) {
				if (shouldBindEmailCatchAllToWorker(env)) {
					// Read again: it may have changed since, and this is the copy a rollback puts back.
					changes.previousCatchAll = await readCatchAll();
					changes.replacedCatchAll = true;
					await ensureEmailRoutingCatchAllToWorker(env, zone.id);
				}
			}
		}

		if (enableSending) {
			// Cloudflare refuses (401, code 2036) while another service's MX records
			// are on the hostname; replacing them follows the same consent as routing.
			const { subdomain, created } = await ensureSendingSubdomain(env, zone.id, normalized, {
				replaceMx: options.replaceMxRecords,
				deletedMx: changes.deletedMxRecords,
			});
			sendingSubdomainTag = subdomain.tag;
			sendingEnabled = subdomain.enabled;
			if (created) changes.createdSendingSubdomainTag = subdomain.tag;
		}
	} catch (error) {
		throw withLostRouting(error, await rollbackDomainProvisioning(env, changes));
	}

	return {
		hostname: normalized,
		zone,
		routingEnabled,
		sendingRequested: enableSending,
		sendingEnabled,
		sendingSubdomainTag,
		routingStatus,
		changes,
	};
}
