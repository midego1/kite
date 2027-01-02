import type { domains } from "@/db/schema";
import type { CatchAllConflict } from "@/lib/domains/catch-all-types";
import type { MxRecordView } from "@/lib/domains/mx-conflict-types";
import type { CfDnsRecord, CfEmailRoutingRule } from "@/lib/cloudflare-api.types";

/**
 * Exactly what one provisioning attempt changed on the Cloudflare zone, so a
 * failure further along can undo its own work and nothing else. Provisioning is
 * idempotent — it happily reuses Email Routing or a sending subdomain the zone
 * already had — and tearing those down would leave the account worse off than
 * the orphaned config the rollback exists to prevent.
 */
export type DomainProvisioningChanges = {
	zoneId: string;
	/** Email Routing was off before this attempt and this attempt turned it on. */
	enabledEmailRouting: boolean;
	/** Tag of a sending subdomain this attempt created; null when one already existed. */
	createdSendingSubdomainTag: string | null;
	/** The zone's catch-all rule as it stood before this attempt overwrote it. */
	/** Where Email Routing's MX records were asked for, and the ids of those the name had before; null until then. */
	routingMx: { hostname: string; before: string[] } | null;
	/** The catch-all was overwritten (or may have been), so a rollback puts `previousCatchAll` back. */
	replacedCatchAll: boolean;
	previousCatchAll: CfEmailRoutingRule | null;
	/** Addresses this attempt pointed at the Worker, filled in as they are created. */
	createdAddressRules: string[];
	/** MX records removed with the user's confirmation, retained so rollback can restore them. */
	deletedMxRecords: CfDnsRecord[];
};

export type DomainProvisioningError = {
	message: string;
	code?: "MX_RECORDS_CONFLICT" | "CATCH_ALL_CONFLICT" | "MIGRATION_PENDING";
	status: number;
	/** The MX records in the way, exactly as Cloudflare gives them. */
	records?: MxRecordView[];
	/** What the zone's catch-all does now, when that is what has to be confirmed. */
	conflict?: CatchAllConflict;
};

export type DomainProvisioningResult = {
	hostname: string;
	zone: { id: string; name: string };
	routingEnabled: boolean;
	sendingRequested: boolean;
	sendingEnabled: boolean;
	sendingSubdomainTag: string | null;
	routingStatus?: string;
	changes: DomainProvisioningChanges;
};

export type DomainPreflightResult = {
	hostname: string;
	zone: { id: string; name: string };
};

export type DomainRow = typeof domains.$inferSelect;
