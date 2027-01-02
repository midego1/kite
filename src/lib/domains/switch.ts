import { and, eq, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { getDb, type AppDatabase } from "@/db";
import { assistantAddresses } from "@/db/schema/assistant-email";
import { domains, mailboxAliases, mailboxes, messages, outboundJobs, users } from "@/db/schema";
import { addressesWithoutWorkerRule, ensureEmailRoutingRuleToWorker, RoutedElsewhereError } from "@/lib/cloudflare-api";
import { isManualZone } from "@/lib/domains/provision";
import type { SwitchOffImpact } from "@/lib/domains/switch-types";
import { hostnameOf, SWITCHED_OFF_ACTION, SWITCHED_ON_ACTION } from "@/lib/domains/switched-off-utils";
import type { DomainRow } from "@/lib/domains/types";
import { systemMailWithout } from "@/lib/email/system-mail";
import { createLogger } from "@/lib/logger.mjs";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { getMailboxesDomainAddresses } from "@/lib/mailboxes/domain-addresses";
import { isNoSuchTableError } from "@/lib/modules/state-utils";

const log = createLogger("domains");

type SwitchedDomain = {
	domain: DomainRow;
	/** Addresses whose rule in Cloudflare could not be checked or made; empty when there is nothing to worry about. */
	unroutedAddresses: string[];
	/** Addresses whose mail a rule in Cloudflare sends elsewhere; that rule stays and they get none of Kite's. */
	keptAddresses: string[];
};

/**
 * Switches a domain on or off. Off touches nothing outside Kite: DNS, providers, mailboxes and rules stay, and sending
 * and receiving are refused from this moment. On makes the Cloudflare rules that mailboxes and aliases made meanwhile
 * did not get. Asking for what it already is changes nothing and is not noted. Throws the database's error about the
 * missing column before migration 0123.
 */
export async function switchDomain(
	env: CloudflareEnv,
	actorUserId: string,
	domain: DomainRow,
	enabled: boolean,
): Promise<SwitchedDomain> {
	const db = getDb(env);
	const disabledAt = enabled ? null : new Date(Math.floor(Date.now() / 1000) * 1000);
	const [changed] = await db
		.update(domains)
		.set({ disabledAt })
		.where(and(eq(domains.id, domain.id), enabled ? isNotNull(domains.disabledAt) : isNull(domains.disabledAt)))
		.returning({ id: domains.id });
	if (!changed)
		return {
			domain: { ...domain, disabledAt: enabled ? null : (domain.disabledAt ?? disabledAt) },
			unroutedAddresses: [],
			keptAddresses: [],
		};
	try {
		const action = enabled ? SWITCHED_ON_ACTION : SWITCHED_OFF_ACTION;
		await createAuditLog(env, { actorUserId, action, metadata: { hostname: domain.hostname } });
	} catch (error) {
		// The switch has worked; saying that it failed would be wrong.
		log.error("domain.switch_not_recorded", { error });
	}
	const { failed, kept } = enabled ? await routeAgain(env, db, domain) : { failed: [], kept: [] };
	return { domain: { ...domain, disabledAt }, unroutedAddresses: failed, keptAddresses: kept };
}

/**
 * Makes the rules this domain's addresses miss, but none for an address whose mail a rule sends elsewhere. Never throws:
 * the domain is on, and the person is told which lack one.
 */
async function routeAgain(
	env: CloudflareEnv,
	db: AppDatabase,
	domain: DomainRow,
): Promise<{ failed: string[]; kept: string[] }> {
	const failed: string[] = [];
	const kept: string[] = [];
	if (domain.receivingProvider !== "cloudflare" || !domain.routingEnabled || isManualZone(domain.zoneId))
		return { failed, kept };
	let missing: string[] = [];
	try {
		missing = await domainAddresses(db, domain);
		missing = await addressesWithoutWorkerRule(env, domain.zoneId, missing);
	} catch (error) {
		log.warn("domain.switch_rules_unchecked", { error });
		return { failed: missing, kept };
	}
	// One after the other: each call reads the zone's rules first, and a rule takes a place in their order.
	for (const address of missing) {
		try {
			await ensureEmailRoutingRuleToWorker(env, domain.zoneId, address, undefined, { newDomain: false });
		} catch (error) {
			if (error instanceof RoutedElsewhereError) {
				kept.push(address);
				continue;
			}
			log.warn("domain.switch_rule_failed", { error });
			failed.push(address);
		}
	}
	return { failed, kept };
}

/** Every address on the domain that Kite takes mail for by name: mailboxes, aliases and the assistant. */
async function domainAddresses(db: AppDatabase, domain: DomainRow): Promise<string[]> {
	const withAlias = db
		.select({ id: mailboxAliases.mailboxId })
		.from(mailboxAliases)
		.where(eq(mailboxAliases.domainId, domain.id));
	const rows = await db
		.select({
			id: mailboxes.id,
			domainId: mailboxes.domainId,
			localPart: mailboxes.localPart,
			useAllDomains: mailboxes.useAllDomains,
		})
		.from(mailboxes)
		.innerJoin(domains, eq(mailboxes.domainId, domains.id))
		.where(
			and(
				eq(domains.userId, domain.userId),
				or(eq(mailboxes.domainId, domain.id), eq(mailboxes.useAllDomains, true), inArray(mailboxes.id, withAlias)),
			),
		);
	const hostname = domain.hostname.toLowerCase();
	const own = [...(await getMailboxesDomainAddresses(db, rows)).values()].flat();
	const addresses = own.filter((address) => hostnameOf(address) === hostname);
	return [...new Set([...addresses, ...(await assistantAddressesOn(db, domain.id, hostname))])];
}

async function assistantAddressesOn(db: AppDatabase, domainId: string, hostname: string): Promise<string[]> {
	try {
		const rows = await db
			.select({ localPart: assistantAddresses.localPart })
			.from(assistantAddresses)
			.where(eq(assistantAddresses.domainId, domainId));
		return rows.map((row) => `${row.localPart}@${hostname}`.toLowerCase());
	} catch (error) {
		if (isNoSuchTableError(error)) return [];
		throw error;
	}
}

/** Whether a stored address, with or without a display name, is on `hostname` itself (never on a subdomain of it). */
function isOn(column: SQLiteColumn, hostname: string): SQL {
	const plain = `@${hostname.toLowerCase()}`;
	const named = `${plain}>`;
	return sql`(substr(lower(${column}), ${-plain.length}) = ${plain} or substr(lower(${column}), ${-named.length}) = ${named})`;
}

/**
 * What switching the domain off would stop, for the question asked first. Counts only, never whose they are. Throws the
 * database's error about the missing column before migration 0123, so nobody is asked about what cannot be done.
 */
export async function switchOffImpact(env: CloudflareEnv, domain: DomainRow): Promise<SwitchOffImpact> {
	const db = getDb(env);
	await db.select({ id: domains.id }).from(domains).where(isNotNull(domains.disabledAt)).limit(1);
	const [systemMail, [waiting], [recovery]] = await Promise.all([
		systemMailWithout(env, domain),
		db
			.select({ total: sql<number>`count(*)` })
			.from(outboundJobs)
			.innerJoin(messages, eq(outboundJobs.messageId, messages.id))
			.where(and(eq(outboundJobs.status, "queued"), isOn(messages.fromAddr, domain.hostname))),
		db
			.select({ total: sql<number>`count(*)` })
			.from(users)
			.where(and(eq(users.disabled, false), isOn(users.resetEmail, domain.hostname))),
	]);
	return {
		...systemMail,
		waitingMessages: waiting?.total ?? 0,
		recoveryAddresses: recovery?.total ?? 0,
		receivingProvider: domain.receivingProvider,
	};
}
