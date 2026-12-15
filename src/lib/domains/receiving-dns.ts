import { createDnsRecord, deleteDnsRecord, listMxRecords } from "@/lib/cloudflare-dns";
import { queryDns } from "@/lib/dns-query";
import { isManualZone } from "@/lib/domains/provision";
import type { CfDnsRecord } from "@/lib/cloudflare-api.types";
import type { DomainRow } from "@/lib/domains/types";

/** Thrown when other mail servers' MX records would shadow the one being added. */
export class MxConflictError extends Error {
	readonly code = "MX_CONFLICT";
	constructor(
		readonly records: { content: string; priority: number }[],
		message = "This domain has MX records for another mail service. Replace them to receive mail here.",
	) {
		super(message);
	}
}

const same = (a: string, b: string) =>
	a.trim().toLowerCase().replace(/\.$/, "") === b.trim().toLowerCase().replace(/\.$/, "");

export async function listDomainMx(env: CloudflareEnv, domain: DomainRow): Promise<CfDnsRecord[]> {
	if (isManualZone(domain.zoneId)) return [];
	return listMxRecords(env, domain.zoneId, domain.hostname);
}

/** The receiving step's detail when the MX could not be looked up. */
export const MX_UNCHECKED = "Could not check DNS from here";

/** Public DNS answers MX data as "<priority> <host>". */
async function hasPublicMx(hostname: string, matches: (target: string) => boolean): Promise<boolean | null> {
	try {
		const answers = await queryDns(hostname, "MX");
		return answers.some((answer) => {
			const mx = answer.match(/^\d+\s+(\S+)\s*$/);
			return mx !== null && matches(mx[1]);
		});
	} catch {
		return null;
	}
}

/**
 * Whether an MX record for `content` is in the zone, or in public DNS when the
 * zone is managed outside Cloudflare; null when that lookup fails.
 */
export async function hasMx(env: CloudflareEnv, domain: DomainRow, content: string): Promise<boolean | null> {
	return hasMxMatching(env, domain, (target) => same(target, content));
}

/**
 * Whether any MX target matching `matches` is published — for a provider that
 * accepts a shape of target (e.g. one of several equivalent hosts) rather
 * than one exact hostname.
 */
export async function hasMxMatching(
	env: CloudflareEnv,
	domain: DomainRow,
	matches: (target: string) => boolean,
): Promise<boolean | null> {
	if (isManualZone(domain.zoneId)) return hasPublicMx(domain.hostname, matches);
	return (await listDomainMx(env, domain)).some((record) => matches(record.content ?? ""));
}

/**
 * Points the domain's MX at `content`. Any other MX record is a conflict (mail
 * goes to the lowest priority), so without `replace` this throws and nothing changes.
 * Returns the records it deleted.
 */
export async function publishMx(
	env: CloudflareEnv,
	domain: DomainRow,
	content: string,
	options: { replace: boolean; priority?: number },
): Promise<CfDnsRecord[]> {
	if (isManualZone(domain.zoneId)) return [];
	const existing = await listDomainMx(env, domain);
	const others = existing.filter((record) => !same(record.content ?? "", content));
	if (others.length > 0 && !options.replace) {
		throw new MxConflictError(
			others.map((record) => ({ content: record.content ?? "", priority: record.priority ?? 0 })),
		);
	}
	for (const record of others) if (record.id) await deleteDnsRecord(env, domain.zoneId, record.id);
	if (!existing.some((record) => same(record.content ?? "", content))) {
		await createDnsRecord(env, domain.zoneId, {
			type: "MX",
			name: domain.hostname,
			content,
			priority: options.priority ?? 10,
			ttl: 3600,
		});
	}
	return others;
}

export async function removeMx(
	env: CloudflareEnv,
	domain: DomainRow,
	matches: (content: string) => boolean,
): Promise<void> {
	if (isManualZone(domain.zoneId)) return;
	for (const record of await listDomainMx(env, domain)) {
		if (record.id && matches(record.content ?? "")) await deleteDnsRecord(env, domain.zoneId, record.id);
	}
}

export const isInboundSmtpMx = (content: string) =>
	/inbound-smtp\.[a-z0-9-]+\.amazonaws\.com\.?$/i.test(content.trim());

/** Resend's own receiving host, `receive-<region>.forge.rmta.net` (upstream Mailflare #323). */
const isResendForgeMx = (content: string) => /^receive-[a-z0-9-]+\.forge\.rmta\.net\.?$/i.test(content.trim());

/** Resend's inbound MX: the SES-shaped host it used first, or its own receiving host. */
export const isResendInboundMx = (content: string) => isInboundSmtpMx(content) || isResendForgeMx(content);

/** The record of a Resend domain that is its receiving MX: labelled "Receiving" by Resend, or by its host. */
export const isResendReceivingRecord = (record: { type: string; value: string; record?: string }) =>
	record.type === "MX" && (record.record === "Receiving" || isResendInboundMx(record.value));
