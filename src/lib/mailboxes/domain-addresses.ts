import { and, eq, inArray } from "drizzle-orm";
import { inJsonArray } from "@/db/chunk-utils";
import type { AppDatabase } from "@/db";
import { domains, mailboxAliases, mailboxes } from "@/db/schema";
import {
	deleteEmailRoutingRuleForAddress,
	ensureEmailRoutingRuleToWorker,
	rollbackEmailRoutingRuleChanges,
} from "@/lib/cloudflare-api";
import { normalizeRecipientLocalPart } from "@/lib/email/recipient-address";
import type { MailboxDomainAddressInput } from "./domain-addresses-types";
import type { CfEmailRoutingRuleChange } from "@/lib/cloudflare-api.types";

export async function getMailboxAliasAddresses(db: AppDatabase, mailboxId: string): Promise<string[]> {
	const aliases = await db
		.select({ localPart: mailboxAliases.localPart, hostname: domains.hostname })
		.from(mailboxAliases)
		.innerJoin(domains, eq(mailboxAliases.domainId, domains.id))
		.where(eq(mailboxAliases.mailboxId, mailboxId));
	return aliases.map((alias) => `${alias.localPart}@${alias.hostname}`.toLowerCase());
}

export async function getMailboxDomainAddresses(
	db: AppDatabase,
	mailbox: MailboxDomainAddressInput,
): Promise<string[]> {
	return (await getMailboxesDomainAddresses(db, [mailbox])).get(mailbox.id) ?? [];
}

/**
 * `getMailboxDomainAddresses` for several mailboxes at once, by mailbox id, in one round of queries whatever their
 * number: the primary domains, the aliases and, for use-all-domains mailboxes, the owners' active domains with the
 * mailboxes and aliases already on them. Only addresses on those active domains can be taken, so only their rows
 * are read, not every mailbox and alias of the install.
 */
export async function getMailboxesDomainAddresses(
	db: AppDatabase,
	list: readonly MailboxDomainAddressInput[],
): Promise<Map<string, string[]>> {
	const result = new Map<string, string[]>();
	if (list.length === 0) return result;
	const mailboxIds = [...new Set(list.map((mailbox) => mailbox.id))];
	const primaryDomainIds = [...new Set(list.map((mailbox) => mailbox.domainId))];
	const allDomains = list.some((mailbox) => mailbox.useAllDomains);
	// The owners of the use-all-domains mailboxes' primary domains, whose active domains they answer on.
	const allDomainsOwners = db
		.select({ userId: domains.userId })
		.from(domains)
		.where(
			inJsonArray(
				domains.id,
				list.filter((mailbox) => mailbox.useAllDomains).map((mailbox) => mailbox.domainId),
			),
		);
	const ownersActiveDomain = and(eq(domains.status, "active"), inArray(domains.userId, allDomainsOwners));
	const [primaryDomains, aliases, availableDomains, assignedMailboxes, assignedAliases] = await Promise.all([
		db
			.select({ id: domains.id, hostname: domains.hostname, userId: domains.userId })
			.from(domains)
			.where(inJsonArray(domains.id, primaryDomainIds)),
		db
			.select({ mailboxId: mailboxAliases.mailboxId, localPart: mailboxAliases.localPart, hostname: domains.hostname })
			.from(mailboxAliases)
			.innerJoin(domains, eq(mailboxAliases.domainId, domains.id))
			.where(inJsonArray(mailboxAliases.mailboxId, mailboxIds)),
		allDomains
			? db
					.select({ id: domains.id, hostname: domains.hostname, userId: domains.userId })
					.from(domains)
					.where(ownersActiveDomain)
			: [],
		allDomains
			? db
					.select({ id: mailboxes.id, domainId: mailboxes.domainId, localPart: mailboxes.localPart })
					.from(mailboxes)
					.innerJoin(domains, eq(mailboxes.domainId, domains.id))
					.where(ownersActiveDomain)
			: [],
		allDomains
			? db
					.select({
						mailboxId: mailboxAliases.mailboxId,
						domainId: mailboxAliases.domainId,
						localPart: mailboxAliases.localPart,
					})
					.from(mailboxAliases)
					.innerJoin(domains, eq(mailboxAliases.domainId, domains.id))
					.where(ownersActiveDomain)
			: [],
	]);
	const primaryById = new Map(primaryDomains.map((domain) => [domain.id, domain]));
	for (const mailbox of list) {
		const primaryDomain = primaryById.get(mailbox.domainId);
		if (!primaryDomain) {
			result.set(mailbox.id, []);
			continue;
		}
		const primaryAddress = `${mailbox.localPart}@${primaryDomain.hostname}`.toLowerCase();
		const aliasAddresses = aliases
			.filter((alias) => alias.mailboxId === mailbox.id)
			.map((alias) => `${alias.localPart}@${alias.hostname}`.toLowerCase());
		if (!mailbox.useAllDomains) {
			result.set(mailbox.id, [...new Set([primaryAddress, ...aliasAddresses])]);
			continue;
		}
		const normalizedLocalPart = normalizeRecipientLocalPart(mailbox.localPart);
		const assignedDomainIds = new Set(
			[
				...assignedMailboxes.filter(
					(item) => item.id !== mailbox.id && normalizeRecipientLocalPart(item.localPart) === normalizedLocalPart,
				),
				...assignedAliases.filter(
					(item) =>
						item.mailboxId !== mailbox.id && normalizeRecipientLocalPart(item.localPart) === normalizedLocalPart,
				),
			].map((item) => item.domainId),
		);
		result.set(mailbox.id, [
			...new Set([
				primaryAddress,
				...availableDomains
					.filter(
						(domain) =>
							domain.userId === primaryDomain.userId &&
							domain.id !== mailbox.domainId &&
							!assignedDomainIds.has(domain.id),
					)
					.map((domain) => `${mailbox.localPart}@${domain.hostname}`.toLowerCase()),
				...aliasAddresses,
			]),
		]);
	}
	return result;
}

export async function ensureMailboxDomainRouting(
	env: CloudflareEnv,
	db: AppDatabase,
	mailbox: MailboxDomainAddressInput,
	changes?: CfEmailRoutingRuleChange[],
): Promise<void> {
	const addresses = await getMailboxDomainAddresses(db, mailbox);
	if (addresses.length === 0) return;
	const [primaryDomain] = await db
		.select({ userId: domains.userId })
		.from(domains)
		.where(eq(domains.id, mailbox.domainId))
		.limit(1);
	if (!primaryDomain) return;
	const availableDomains = await db
		.select({ hostname: domains.hostname, zoneId: domains.zoneId, receivingProvider: domains.receivingProvider })
		.from(domains)
		.where(eq(domains.userId, primaryDomain.userId));
	const domainsByHostname = new Map(availableDomains.map((domain) => [domain.hostname.toLowerCase(), domain]));

	// Wait for every request before a caller rolls back a failed attempt.
	const results = await Promise.allSettled(
		addresses.map(async (address) => {
			const hostname = address.slice(address.lastIndexOf("@") + 1);
			const domain = domainsByHostname.get(hostname);
			// Worker routes only matter when Cloudflare is what receives this domain's mail.
			if (!domain || domain.receivingProvider !== "cloudflare") return;
			try {
				await ensureEmailRoutingRuleToWorker(env, domain.zoneId, address, changes);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				throw new Error(`Could not set up mail for ${address}: ${message}`, { cause: error });
			}
		}),
	);
	const failure = results.find((result) => result.status === "rejected");
	if (failure?.status === "rejected") throw failure.reason;
}

/**
 * `ensureMailboxDomainRouting` that leaves no trace when it fails: one domain Cloudflare refuses must not leave the
 * others with rules for a mailbox that was never created. The error names the address that failed, which with
 * use-all-domains is often not on the mailbox's own domain.
 */
export async function provisionMailboxDomainRouting(
	env: CloudflareEnv,
	db: AppDatabase,
	mailbox: MailboxDomainAddressInput,
): Promise<void> {
	const changes: CfEmailRoutingRuleChange[] = [];
	try {
		await ensureMailboxDomainRouting(env, db, mailbox, changes);
	} catch (error) {
		try {
			await rollbackEmailRoutingRuleChanges(env, changes);
		} catch (rollbackError) {
			console.error("rollbackEmailRoutingRuleChanges", rollbackError);
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`${message} Some new routing rules could not be removed. Check Email Routing in Cloudflare.`, {
				cause: error,
			});
		}
		throw error;
	}
}

export async function removeMailboxDomainRouting(
	env: CloudflareEnv,
	db: AppDatabase,
	mailbox: MailboxDomainAddressInput,
): Promise<void> {
	const addresses = await getMailboxDomainAddresses(db, mailbox);
	if (addresses.length === 0) return;
	const [primaryDomain] = await db
		.select({ userId: domains.userId })
		.from(domains)
		.where(eq(domains.id, mailbox.domainId))
		.limit(1);
	if (!primaryDomain) return;
	const availableDomains = await db
		.select({ hostname: domains.hostname, zoneId: domains.zoneId })
		.from(domains)
		.where(eq(domains.userId, primaryDomain.userId));
	const domainsByHostname = new Map(availableDomains.map((domain) => [domain.hostname.toLowerCase(), domain]));

	await Promise.all(
		addresses.map(async (address) => {
			const hostname = address.slice(address.lastIndexOf("@") + 1);
			const domain = domainsByHostname.get(hostname);
			if (domain) await deleteEmailRoutingRuleForAddress(env, domain.zoneId, address);
		}),
	);
}
