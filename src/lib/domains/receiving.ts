import { and, eq, ne, or } from "drizzle-orm";
import { getDb } from "@/db";
import { domains, mailboxAliases, mailboxes } from "@/db/schema";
import { disableEmailRouting, ensureEmailRoutingRuleToWorker, RoutedElsewhereError } from "@/lib/cloudflare-api";
import { deleteDnsRecord } from "@/lib/cloudflare-dns";
import { deleteEmailRoutingRulesForDomain } from "@/lib/domains/cloudflare-cleanup";
import { removeMxRecords } from "@/lib/domains/mx-records";
import { setupDomainDnsRecord } from "@/lib/domains/dns-setup";
import { isManualZone } from "@/lib/domains/provision";
import { adoptCloudflareZone } from "@/lib/domains/adopt-zone";
import { listDomainMx, MxConflictError } from "@/lib/domains/receiving-dns";
import { removeResendReceiving, setupResendReceiving, hasResendReceivingConfig } from "@/lib/domains/resend-receiving";
import { hasSesReceivingConfig, removeSesReceiving, setupSesReceiving } from "@/lib/aws/ses-receiving";
import { ensureMailboxDomainRouting } from "@/lib/mailboxes/domain-addresses";
import type { DomainRow } from "@/lib/domains/types";

export type ReceivingProviderId = "none" | "cloudflare" | "resend" | "ses";
export type ConfigurableReceiving = Exclude<ReceivingProviderId, "none">;

const isCloudflareMx = (content: string) => content.toLowerCase().replace(/\.$/, "").endsWith(".mx.cloudflare.net");

/**
 * Email Routing on the zone, the MX and the Worker routes for this domain's mailboxes. A
 * domain added with DNS skipped gets its Cloudflare zone first (`adoptCloudflareZone`).
 */
export async function setupCloudflareReceiving(
	env: CloudflareEnv,
	skippedOrManaged: DomainRow,
	options: { replaceMx: boolean },
): Promise<string[]> {
	const domain = await adoptCloudflareZone(env, skippedOrManaged);
	if (isManualZone(domain.zoneId)) throw new Error("Cloudflare Email Routing needs a domain on a Cloudflare zone");
	const foreign = (await listDomainMx(env, domain)).filter((record) => !isCloudflareMx(record.content ?? ""));
	if (foreign.length > 0 && !options.replaceMx) {
		throw new MxConflictError(
			foreign.map((record) => ({ content: record.content ?? "", priority: record.priority ?? 0 })),
		);
	}
	if (foreign.length > 0) await removeMxRecords(env, domain.zoneId, domain.hostname, []);
	await setupDomainDnsRecord(env, domain, "mx");

	// Cleaning up Cloudflare receiving deletes the per-address Worker routes; put them back.
	const db = getDb(env);
	const mailboxRows = await db
		.select({
			id: mailboxes.id,
			domainId: mailboxes.domainId,
			localPart: mailboxes.localPart,
			useAllDomains: mailboxes.useAllDomains,
		})
		.from(mailboxes)
		.innerJoin(domains, eq(mailboxes.domainId, domains.id))
		.where(
			and(eq(domains.userId, domain.userId), or(eq(mailboxes.domainId, domain.id), eq(mailboxes.useAllDomains, true))),
		);
	// An alias here of a mailbox that lives elsewhere. The mailboxes above bring their own aliases along.
	const routed = new Set(mailboxRows.map((mailbox) => mailbox.id));
	const aliasRows = (
		await db
			.select({ mailboxId: mailboxAliases.mailboxId, localPart: mailboxAliases.localPart })
			.from(mailboxAliases)
			.where(eq(mailboxAliases.domainId, domain.id))
	).filter((alias) => !routed.has(alias.mailboxId));
	// An address whose mail a rule in Cloudflare sends elsewhere is left to that rule, and named to the person.
	const kept: string[] = [];
	await Promise.allSettled([
		...mailboxRows.map(async (mailbox) => {
			kept.push(...(await ensureMailboxDomainRouting(env, db, mailbox, undefined, {})));
		}),
		...aliasRows.map(async (alias) => {
			const address = `${alias.localPart}@${domain.hostname}`;
			await ensureEmailRoutingRuleToWorker(env, domain.zoneId, address, undefined, { newDomain: false }).catch(
				(error: unknown) => {
					if (!(error instanceof RoutedElsewhereError)) throw error;
					kept.push(error.address);
				},
			);
		}),
	]);
	return [...new Set(kept)].filter((address) => address.endsWith(`@${domain.hostname}`)).sort();
}

export async function removeCloudflareReceiving(env: CloudflareEnv, domain: DomainRow): Promise<void> {
	if (isManualZone(domain.zoneId)) return;
	await deleteEmailRoutingRulesForDomain(env, domain.zoneId, domain.hostname);
	await removeCloudflareMx(env, domain);
	const db = getDb(env);
	const [otherDomainOnZone] = await db
		.select({ id: domains.id })
		.from(domains)
		.where(and(eq(domains.zoneId, domain.zoneId), ne(domains.id, domain.id)))
		.limit(1);
	if (domain.routingEnabled && !otherDomainOnZone) await disableEmailRouting(env, domain.zoneId);
	await db.update(domains).set({ routingEnabled: false }).where(eq(domains.id, domain.id));
}

async function removeCloudflareMx(env: CloudflareEnv, domain: DomainRow): Promise<void> {
	for (const record of await listDomainMx(env, domain)) {
		if (record.id && isCloudflareMx(record.content ?? "")) await deleteDnsRecord(env, domain.zoneId, record.id);
	}
}

/** Sets the provider up; returns the addresses on the domain whose mail a rule in Cloudflare keeps sending elsewhere. */
export async function setupReceiving(
	env: CloudflareEnv,
	domain: DomainRow,
	provider: ConfigurableReceiving,
	origin: string,
	options: { replaceMx: boolean },
): Promise<string[]> {
	if (provider === "cloudflare") return setupCloudflareReceiving(env, domain, options);
	if (provider === "resend") await setupResendReceiving(env, domain, origin, options);
	else await setupSesReceiving(env, domain, origin, options);
	return [];
}

export async function removeReceiving(
	env: CloudflareEnv,
	domain: DomainRow,
	provider: ConfigurableReceiving,
): Promise<void> {
	if (provider === "cloudflare") return removeCloudflareReceiving(env, domain);
	if (provider === "resend") return removeResendReceiving(env, domain);
	return removeSesReceiving(env, domain);
}

/** Which providers have leftover receiving configuration (null = could not tell). */
export async function receivingPresence(
	env: CloudflareEnv,
	domain: DomainRow,
): Promise<Record<ConfigurableReceiving, boolean | null>> {
	const [resend, ses] = await Promise.all([hasResendReceivingConfig(env, domain), hasSesReceivingConfig(env, domain)]);
	return { cloudflare: domain.routingEnabled, resend, ses };
}
