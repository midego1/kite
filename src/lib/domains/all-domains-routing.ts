import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { domains, mailboxes } from "@/db/schema";
import { ensureEmailRoutingRuleToWorker, RoutedElsewhereError } from "@/lib/cloudflare-api";
import { shouldBindEmailCatchAllToWorker } from "@/lib/domains/provision";
import { isZoneApex } from "@/lib/domains/utils";
import { ensureMailboxDomainRouting, getMailboxesDomainAddresses } from "@/lib/mailboxes/domain-addresses";

type RulesOnlyDomain = { zoneId: string; hostname: string };

/** The added domain when its mail reaches Kite by rules per address alone: a subdomain that receives through Cloudflare. */
export function rulesOnlyDomain(
	env: CloudflareEnv,
	added: { hostname: string; zone: { id: string; name: string } },
	receivesHere: boolean,
): RulesOnlyDomain | undefined {
	if (!receivesHere || !shouldBindEmailCatchAllToWorker(env) || isZoneApex(added.hostname, added.zone.name)) return;
	return { zoneId: added.zone.id, hostname: added.hostname };
}

/**
 * Points the owner's all-domains mailboxes at a domain that was just added. With `onlyRules`, for a subdomain of a
 * Cloudflare zone, these rules are all that brings its mail to Kite, since it has no catch-all: an address whose rule
 * could not be made is tried once more and returned when that fails too, so the person can be told. An address whose
 * mail a rule in Cloudflare sends elsewhere gets no second rule (`kept`).
 */
export async function routeAllDomainsMailboxes(
	env: CloudflareEnv,
	userId: string,
	hostname: string,
	onlyRules?: RulesOnlyDomain,
): Promise<{ unrouted: string[]; kept: string[] }> {
	const db = getDb(env);
	const list = await db
		.select({
			id: mailboxes.id,
			domainId: mailboxes.domainId,
			localPart: mailboxes.localPart,
			useAllDomains: mailboxes.useAllDomains,
		})
		.from(mailboxes)
		.innerJoin(domains, eq(mailboxes.domainId, domains.id))
		.where(and(eq(domains.userId, userId), eq(mailboxes.useAllDomains, true)));
	const results = await Promise.allSettled(
		list.map((mailbox) => ensureMailboxDomainRouting(env, db, mailbox, undefined, { newDomain: hostname })),
	);
	const failed = list.filter((_, index) => results[index].status === "rejected");
	const kept: string[] = [];
	for (const result of results) {
		if (result.status === "rejected") console.warn("ensureMailboxDomainRouting", result.reason);
		else kept.push(...result.value);
	}
	if (!onlyRules || failed.length === 0) return { unrouted: [], kept };

	// A mailbox also fails for a rule on one of its other domains, which says nothing about this one.
	const addresses = [...(await getMailboxesDomainAddresses(db, failed)).values()]
		.flat()
		.filter((address) => address.endsWith(`@${onlyRules.hostname}`));
	const unrouted: string[] = [];
	for (const address of new Set(addresses)) {
		try {
			await ensureEmailRoutingRuleToWorker(env, onlyRules.zoneId, address, undefined, { newDomain: true });
		} catch (error) {
			(error instanceof RoutedElsewhereError ? kept : unrouted).push(address);
		}
	}
	return { unrouted, kept };
}
