import { and, eq, inArray, or, sql } from "drizzle-orm";
import { inJsonArray } from "@/db/chunk-utils";
import { getDb, type AppDatabase } from "@/db";
import { domains, mailboxAliases, mailboxes } from "@/db/schema";
import { findEmailRoutingRulesForAddress, rollbackEmailRoutingRuleChanges } from "@/lib/cloudflare-api";
import type { CfEmailRoutingRuleChange } from "@/lib/cloudflare-api.types";
import { primaryDatabase } from "@/lib/d1-session-utils";
import { isAssistantAddressTaken } from "@/lib/email/routing";
import { ensureMailboxDomainRouting, getMailboxesDomainAddresses, MailboxRoutingError } from "./domain-addresses";
import type { MailboxDomainAddressInput } from "./domain-addresses-types";

const NOT_SAVED = "The mailbox may not have been saved. Check it and try again.";
const MAY_BE_LEFT =
	"Some changes of this attempt may not have been undone. Check the mailbox and Email Routing in Cloudflare.";

/** Routes a mailbox whose row was just inserted. When that fails, the row and the rules this attempt made go again. */
export async function routeNewMailbox(
	env: CloudflareEnv,
	db: AppDatabase,
	mailbox: MailboxDomainAddressInput,
): Promise<void> {
	const changes: CfEmailRoutingRuleChange[] = [];
	try {
		await ensureMailboxDomainRouting(env, db, mailbox, changes);
	} catch (error) {
		// The row goes first: while it is there, its addresses count as in use and their rules would stay.
		const removed = await succeeds(() => db.delete(mailboxes).where(eq(mailboxes.id, mailbox.id)));
		const undone = await succeeds(() => undoRoutingChanges(env, changes));
		throw routingFailure(error, removed && undone);
	}
}

/**
 * Saves a mailbox's settings. Turning on "Use all domains" makes the rules first and takes them back when they or
 * the save fail. With the setting already on, missing rules are only repaired: one that could be put back stays,
 * also when another domain is refused. An address whose mail a rule in Cloudflare sends elsewhere is left to it and
 * returned: a second rule would be a gamble on which of the two Cloudflare runs.
 */
export async function saveMailboxSettings(
	env: CloudflareEnv,
	db: AppDatabase,
	mailbox: MailboxDomainAddressInput,
	values: Partial<typeof mailboxes.$inferInsert>,
): Promise<string[]> {
	let kept: string[] = [];
	const save = async () => {
		if (Object.keys(values).length > 0) await db.update(mailboxes).set(values).where(eq(mailboxes.id, mailbox.id));
		return kept;
	};
	if (values.useAllDomains !== true) return save();
	const routed = { ...mailbox, useAllDomains: true };
	if (mailbox.useAllDomains) {
		try {
			kept = await ensureMailboxDomainRouting(env, db, routed, undefined, {});
		} catch (error) {
			throw routingFailure(error, true);
		}
		return save();
	}
	const changes: CfEmailRoutingRuleChange[] = [];
	try {
		kept = await ensureMailboxDomainRouting(env, db, routed, changes, {});
		return await save();
	} catch (error) {
		throw routingFailure(error, await succeeds(() => undoRoutingChanges(env, changes)));
	}
}

/** What went wrong in words an admin may read; a database error, which carries SQL, is only kept as the cause. */
function routingFailure(error: unknown, undone: boolean): MailboxRoutingError {
	const message = error instanceof MailboxRoutingError ? error.message : NOT_SAVED;
	return new MailboxRoutingError(undone ? message : `${message} ${MAY_BE_LEFT}`, { cause: error });
}

async function succeeds(step: () => Promise<unknown>): Promise<boolean> {
	try {
		await step();
		return true;
	} catch (error) {
		console.error("mailbox routing cleanup", error);
		return false;
	}
}

/**
 * Takes back the rules of a failed attempt, except those of an address that is in use by now: an attempt beside
 * this one may have found the rule and relied on it. Throws when a change may still be there.
 */
async function undoRoutingChanges(env: CloudflareEnv, changes: CfEmailRoutingRuleChange[]): Promise<void> {
	if (changes.length === 0) return;
	const found = await Promise.allSettled(changes.map((change) => withRuleIds(env, change)));
	const known = found.flatMap((result) => (result.status === "fulfilled" ? result.value : []));
	if (known.length > 0) {
		// Right before the deletes and from the primary: a replica may not have what was saved a moment ago.
		const inUse = await addressesInUse(
			getDb({ DB: primaryDatabase(env.DB) }),
			known.map((change) => change.address),
		);
		await rollbackEmailRoutingRuleChanges(
			env,
			known.filter((change) => !inUse.has(change.address)),
		);
	}
	const unknown = found.find((result) => result.status === "rejected");
	if (unknown) throw unknown.reason;
}

/** A rule whose create request got no clear answer is looked up; the attempt asked for it because none was there. */
async function withRuleIds(env: CloudflareEnv, change: CfEmailRoutingRuleChange): Promise<CfEmailRoutingRuleChange[]> {
	if (change.ruleId) return [change];
	const rules = await findEmailRoutingRulesForAddress(env, change.zoneId, change.address);
	return rules.map((rule) => ({ ...change, ruleId: rule.id }));
}

/** Which of `addresses` a mailbox (also a disabled one), an alias or the assistant has, as the database says now. */
async function addressesInUse(db: AppDatabase, addresses: string[]): Promise<Set<string>> {
	const hostnames = [...new Set(addresses.map((address) => address.slice(address.lastIndexOf("@") + 1)))];
	const hosts = await db
		.select({ id: domains.id, hostname: domains.hostname, userId: domains.userId })
		.from(domains)
		.where(inJsonArray(sql`lower(${domains.hostname})`, hostnames));
	const hostIds = hosts.map((host) => host.id);
	const ownersDomains = db
		.select({ id: domains.id })
		.from(domains)
		.where(inJsonArray(domains.userId, [...new Set(hosts.map((host) => host.userId))]));
	const withAlias = db
		.select({ id: mailboxAliases.mailboxId })
		.from(mailboxAliases)
		.where(inJsonArray(mailboxAliases.domainId, hostIds));
	const candidates = await db
		.select({
			id: mailboxes.id,
			domainId: mailboxes.domainId,
			localPart: mailboxes.localPart,
			useAllDomains: mailboxes.useAllDomains,
		})
		.from(mailboxes)
		.where(
			or(
				inJsonArray(mailboxes.domainId, hostIds),
				inArray(mailboxes.id, withAlias),
				and(eq(mailboxes.useAllDomains, true), inArray(mailboxes.domainId, ownersDomains)),
			),
		);
	const inUse = new Set([...(await getMailboxesDomainAddresses(db, candidates)).values()].flat());
	for (const address of addresses) {
		const at = address.lastIndexOf("@");
		const host = hosts.find((item) => item.hostname.toLowerCase() === address.slice(at + 1));
		if (host && (await isAssistantAddressTaken(db, host.id, address.slice(0, at)))) inUse.add(address);
	}
	return inUse;
}
