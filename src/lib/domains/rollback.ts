import {
	deleteEmailRoutingRuleForAddress,
	deleteSendingSubdomain,
	disableEmailRouting,
	getEmailRoutingSettings,
} from "@/lib/cloudflare-api";
import { restoreEmailRoutingCatchAll } from "@/lib/domains/catch-all-routing";
import { removeNewCloudflareMx, restoreMxRecords } from "@/lib/domains/mx-records";
import { catchAllInUse, routingActions, routingActionText } from "@/lib/domains/catch-all-utils";
import type { CfDnsRecord, CfEmailRoutingRule } from "@/lib/cloudflare-api.types";
import type { DomainProvisioningChanges } from "@/lib/domains/types";

/** What a rollback could not put back. */
export type LostRouting = {
	/** Another service's MX records that are gone. */
	mx: CfDnsRecord[];
	/** Email Routing's new MX records that are still there. */
	addedMx: CfDnsRecord[];
	/** The name whose MX records could not be looked at, so that new ones may be there still. */
	uncheckedMx: string | null;
	catchAll: CfEmailRoutingRule | null;
	/** Email Routing was turned on and is, or may be, on still. */
	routingOn: boolean;
};

const mxList = (records: CfDnsRecord[]) => records.map((record) => `${record.priority} ${record.content}`).join(", ");

async function attempt(label: string, run: () => Promise<unknown>): Promise<boolean> {
	try {
		await run();
		return true;
	} catch (err) {
		// A rollback runs while another error is already on its way to the caller,
		// so a failure here must be logged, never thrown — it would mask the cause.
		console.warn(`rollbackDomainProvisioning: ${label}`, err);
		return false;
	}
}

/**
 * Undo exactly what a provisioning attempt changed on the zone, so a failed
 * signup or domain add leaves the Cloudflare account as it was rather than
 * stranding Email Routing and a sending subdomain with nothing referencing them.
 *
 * Anything the attempt merely reused is deliberately left alone. Returns what it replaced and could not put back: mail
 * goes the wrong way until somebody does, so the caller has to say so (`withLostRouting`).
 */
export async function rollbackDomainProvisioning(
	env: CloudflareEnv,
	changes: DomainProvisioningChanges,
): Promise<LostRouting> {
	const { zoneId } = changes;
	let catchAll: CfEmailRoutingRule | null = null;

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
	let restored = true;
	if (changes.replacedCatchAll) {
		restored = await attempt("restoreEmailRoutingCatchAll", () =>
			restoreEmailRoutingCatchAll(env, zoneId, changes.previousCatchAll),
		);
	}

	let routingOn = false;
	if (changes.enabledEmailRouting && !(await attempt("disableEmailRouting", () => disableEmailRouting(env, zoneId)))) {
		// It is also refused when it never went on, which is nothing to report.
		const settings = await getEmailRoutingSettings(env, zoneId).catch(() => null);
		routingOn = settings?.enabled !== false;
	}
	if (!restored && (!changes.enabledEmailRouting || routingOn) && catchAllInUse(changes.previousCatchAll))
		catchAll = changes.previousCatchAll;

	// Also after switching Email Routing off, which need not clear the records of a subdomain. Before restoring: beside
	// these, another service's records would get only part of the mail.
	let addedMx: CfDnsRecord[] = [];
	let uncheckedMx: string | null = null;
	const { routingMx } = changes;
	if (routingMx) {
		const checked = await attempt("removeNewCloudflareMx", async () => {
			addedMx = await removeNewCloudflareMx(env, zoneId, routingMx);
		});
		if (!checked) uncheckedMx = routingMx.hostname;
	}
	const mx = await restoreMxRecords(env, zoneId, changes.deletedMxRecords);
	// The error that names these can be missed; the log keeps what has to be repaired by hand.
	if (mx.length > 0) console.error(`Domain setup was undone, but these MX records are gone: ${mxList(mx)}`);
	if (addedMx.length > 0) console.error(`Domain setup was undone, but these MX records stayed: ${mxList(addedMx)}`);
	if (catchAll) console.error("Domain setup was undone, but the catch-all could not be put back");
	if (routingOn) console.error("Domain setup was undone, but Email Routing could not be turned off again");
	return { mx, addedMx, uncheckedMx, catchAll, routingOn };
}

/** The error of a failed attempt, naming the MX records and the catch-all that are gone because of it. */
export function withLostRouting(error: unknown, lost: LostRouting): unknown {
	const parts: string[] = [];
	if (lost.catchAll)
		parts.push(
			`The catch-all in Cloudflare Email Routing was replaced and could not be put back. Set it again there: ${routingActionText(routingActions(lost.catchAll))}.`,
		);
	if (lost.routingOn)
		parts.push(
			"Email Routing was turned on and could not be turned off again. Look in Cloudflare whether it should stay on.",
		);
	if (lost.addedMx.length > 0)
		parts.push(
			`These MX records of Cloudflare Email Routing were added and could not be removed. Delete them in Cloudflare: ${mxList(lost.addedMx)}.`,
		);
	if (lost.uncheckedMx)
		parts.push(
			`The MX records of ${lost.uncheckedMx} could not be checked afterwards. Look in Cloudflare whether new ones of Email Routing are still there.`,
		);
	if (lost.mx.length > 0) {
		parts.push(
			`These MX records were deleted and could not be put back. Add them again in Cloudflare, or mail for the domain does not arrive: ${mxList(lost.mx)}`,
		);
	}
	if (parts.length === 0) return error;
	return new Error([error instanceof Error ? error.message : "Domain setup failed", ...parts].join(" "));
}
