import { and, asc, eq, ne, not } from "drizzle-orm";
import { getDb } from "@/db";
import { inJsonArray } from "@/db/chunk-utils";
import { domains, mailboxes, users } from "@/db/schema";
import { listSwitchedOffDomains } from "@/lib/domains/switched-off";
import { formatEmailAddress } from "@/lib/email/address";
import { getOutboundProviderConfig, sendThroughProvider } from "@/lib/email/outbound-provider";
import type { SystemMailInput } from "@/lib/email/system-mail-types";
import { createLogger } from "@/lib/logger.mjs";

const log = createLogger("system-mail");

/**
 * Mail the application sends on its own behalf (password resets). It goes
 * straight through the send binding: no Sent copy, no contact upsert, no
 * webhooks, and the auto-generated headers mail systems expect.
 *
 * The From address is the primary mailbox of the first administrator on a
 * domain that can send; if no domain has sending enabled there is nothing to
 * send from, and the caller decides what to tell the user. A domain that is
 * switched off counts as one that cannot send, and the log says so.
 */
export async function sendSystemEmail(env: CloudflareEnv, input: SystemMailInput): Promise<boolean> {
	const sender = await pickSystemSender(env, input.hostname);
	if (!sender) {
		const switchedOff = await listSwitchedOffDomains(getDb(env));
		if (switchedOff.length && (await findSystemSender(env, { hostname: input.hostname, without: [] })))
			log.warn("system_mail.domain_switched_off");
		return false;
	}

	const from = formatEmailAddress(sender.address, sender.name);
	await sendThroughProvider(env, await getOutboundProviderConfig(env, from), {
		from,
		to: [input.to],
		subject: input.subject,
		text: input.text,
		html: input.html,
		headers: {
			"Auto-Submitted": "auto-generated",
			"X-Auto-Response-Suppress": "All",
		},
	});
	return true;
}

/** The address system mail goes out from; never one on a domain that is switched off. */
export async function pickSystemSender(
	env: CloudflareEnv,
	hostname?: string,
): Promise<{ address: string; name: string } | null> {
	const without = (await listSwitchedOffDomains(getDb(env))).map((domain) => domain.id);
	return findSystemSender(env, { hostname, without });
}

/** What switching a domain off does to system mail: whether it goes out from there now, and whether another can take over. */
export async function systemMailWithout(
	env: CloudflareEnv,
	domain: { id: string; hostname: string },
): Promise<{ sendsSystemMail: boolean; onlySystemSender: boolean }> {
	const now = await pickSystemSender(env);
	if (!now?.address.toLowerCase().endsWith(`@${domain.hostname.toLowerCase()}`))
		return { sendsSystemMail: false, onlySystemSender: false };
	const switchedOff = (await listSwitchedOffDomains(getDb(env))).map((other) => other.id);
	const next = await findSystemSender(env, { without: [...switchedOff, domain.id] });
	return { sendsSystemMail: true, onlySystemSender: !next };
}

async function findSystemSender(
	env: CloudflareEnv,
	{ hostname, without }: { hostname?: string; without: string[] },
): Promise<{ address: string; name: string } | null> {
	const db = getDb(env);
	const rows = await db
		.select({
			localPart: mailboxes.localPart,
			displayName: mailboxes.displayName,
			hostname: domains.hostname,
			role: users.role,
			provider: domains.sendingProvider,
			cloudflareSending: domains.sendingEnabled,
		})
		.from(mailboxes)
		.innerJoin(domains, eq(mailboxes.domainId, domains.id))
		.innerJoin(users, eq(mailboxes.userId, users.id))
		.where(
			and(
				ne(domains.sendingProvider, "none"),
				...(hostname ? [eq(domains.hostname, hostname.toLowerCase())] : []),
				...(without.length ? [not(inJsonArray(domains.id, without))] : []),
				eq(mailboxes.disabled, false),
				eq(users.disabled, false),
			),
		)
		.orderBy(asc(mailboxes.createdAt))
		.limit(50);
	// Cloudflare sending only works once the zone's sending subdomain is enabled;
	// Resend is verified per domain in Resend itself.
	const usable = rows.filter((row) => row.provider !== "cloudflare" || row.cloudflareSending);
	const chosen = usable.find((row) => row.role === "admin") ?? usable[0];
	if (!chosen) return null;
	return { address: `${chosen.localPart}@${chosen.hostname}`, name: chosen.displayName ?? "Kite" };
}
