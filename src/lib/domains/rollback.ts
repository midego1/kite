import { deleteEmailRoutingRuleForAddress, deleteSendingSubdomain, disableEmailRouting } from "@/lib/cloudflare-api";
import { restoreEmailRoutingCatchAll } from "@/lib/domains/catch-all-routing";
import { restoreMxRecords } from "@/lib/domains/mx-records";
import type { CfDnsRecord } from "@/lib/cloudflare-api.types";
import type { DomainProvisioningChanges } from "@/lib/domains/types";

async function attempt(label: string, run: () => Promise<unknown>): Promise<void> {
	try {
		await run();
	} catch (err) {
		// A rollback runs while another error is already on its way to the caller,
		// so a failure here must be logged, never thrown — it would mask the cause.
		console.warn(`rollbackDomainProvisioning: ${label}`, err);
	}
}

/**
 * Undo exactly what a provisioning attempt changed on the zone, so a failed
 * signup or domain add leaves the Cloudflare account as it was rather than
 * stranding Email Routing and a sending subdomain with nothing referencing them.
 *
 * Anything the attempt merely reused is deliberately left alone. Returns the MX records it deleted and could not put
 * back: mail for the domain goes nowhere until somebody does, so the caller has to say so (`withLostMx`).
 */
export async function rollbackDomainProvisioning(
	env: CloudflareEnv,
	changes: DomainProvisioningChanges,
): Promise<CfDnsRecord[]> {
	const { zoneId } = changes;

	for (const address of changes.createdAddressRules) {
		await attempt(`deleteEmailRoutingRuleForAddress ${address}`, () =>
			deleteEmailRoutingRuleForAddress(env, zoneId, address),
		);
	}

	if (changes.createdSendingSubdomainTag) {
		await attempt("deleteSendingSubdomain", () =>
			deleteSendingSubdomain(env, zoneId, changes.createdSendingSubdomainTag!),
		);
	}

	// Restore before disabling: Cloudflare keeps the routing config around when
	// Email Routing is switched off, so leaving the Worker catch-all in place would
	// quietly resurrect it the next time someone re-enables routing on the zone.
	if (changes.previousCatchAll || changes.enabledEmailRouting) {
		await attempt("restoreEmailRoutingCatchAll", () =>
			restoreEmailRoutingCatchAll(env, zoneId, changes.previousCatchAll),
		);
	}

	if (changes.enabledEmailRouting) {
		await attempt("disableEmailRouting", () => disableEmailRouting(env, zoneId));
	}

	return restoreMxRecords(env, zoneId, changes.deletedMxRecords);
}

/** The error of a failed attempt, naming the MX records that are gone because of it. */
export function withLostMx(error: unknown, lost: CfDnsRecord[]): unknown {
	if (lost.length === 0) return error;
	const reason = error instanceof Error ? error.message : "Domain setup failed";
	const records = lost.map((record) => `${record.priority} ${record.content}`).join(", ");
	return new Error(
		`${reason} These MX records were deleted and could not be put back. Add them again in Cloudflare, or mail for the domain does not arrive: ${records}`,
	);
}
