import { createDnsRecord, deleteDnsRecord, listMxRecords } from "@/lib/cloudflare-dns";
import { MxConflictError, mayReplaceMx, mxRecordViews } from "@/lib/domains/mx-conflict";
import type { MxReplacement } from "@/lib/domains/mx-conflict-types";
import type { CfDnsRecord } from "@/lib/cloudflare-api.types";
import type { CloudflareDnsRecordCreate } from "@/lib/cloudflare-dns.types";

function isCloudflareEmailRoutingMx(record: CfDnsRecord): boolean {
	return record.content?.toLowerCase().replace(/\.$/, "").endsWith(".mx.cloudflare.net") ?? false;
}

function toCreateInput(record: CfDnsRecord): CloudflareDnsRecordCreate {
	if (!record.name || !record.content || record.priority === undefined) {
		throw new Error("Cloudflare returned an incomplete MX record");
	}

	return {
		type: "MX",
		name: record.name,
		content: record.content,
		priority: record.priority,
		ttl: record.ttl ?? 1,
		...(record.proxied === undefined ? {} : { proxied: record.proxied }),
		...(record.comment === undefined ? {} : { comment: record.comment }),
		...(record.tags === undefined ? {} : { tags: record.tags }),
	};
}

export async function removeMxRecords(
	env: CloudflareEnv,
	zoneId: string,
	hostname: string,
	deleted: CfDnsRecord[],
): Promise<void> {
	await deleteMxRecords(env, zoneId, await listConflictingMxRecords(env, zoneId, hostname), deleted);
}

/**
 * Deletes exactly these records, noting each in `deleted` so that a rollback can put it back. When a delete fails, its
 * answer may be all that was lost: unless the record is seen to be there still, it counts as deleted.
 */
export async function deleteMxRecords(
	env: CloudflareEnv,
	zoneId: string,
	records: CfDnsRecord[],
	deleted: CfDnsRecord[],
): Promise<void> {
	for (const record of records) {
		if (!record.id) throw new Error("Cloudflare returned an MX record without an id");
		try {
			await deleteDnsRecord(env, zoneId, record.id);
		} catch (error) {
			const now = await listMxRecords(env, zoneId, record.name ?? "").catch(() => []);
			if (!now.some((item) => item.id === record.id)) deleted.push(record);
			throw error;
		}
		deleted.push(record);
	}
}

/** MX records on `hostname` that point somewhere other than Cloudflare Email Routing. */
export async function listConflictingMxRecords(
	env: CloudflareEnv,
	zoneId: string,
	hostname: string,
): Promise<CfDnsRecord[]> {
	const records = await listMxRecords(env, zoneId, hostname);
	return records.filter((record) => !isCloudflareEmailRoutingMx(record));
}

/**
 * Another mail service's MX records on `hostname` that may be deleted, read before anything is changed. Throws
 * MxConflictError, with the records there now, unless `replacement` covers exactly those.
 */
export async function replaceableMxRecords(
	env: CloudflareEnv,
	zoneId: string,
	hostname: string,
	replacement: MxReplacement | undefined,
): Promise<CfDnsRecord[]> {
	const records = await listConflictingMxRecords(env, zoneId, hostname);
	if (records.length > 0 && !mayReplaceMx(records, replacement)) throw new MxConflictError(mxRecordViews(records));
	return records;
}

/** The ids of Email Routing's own MX records on `hostname`. */
export async function cloudflareMxIds(env: CloudflareEnv, zoneId: string, hostname: string): Promise<string[]> {
	const records = await listMxRecords(env, zoneId, hostname);
	return records.filter(isCloudflareEmailRoutingMx).flatMap((record) => record.id ?? []);
}

/**
 * Deletes Email Routing's MX records that `hostname` did not have `before`, so that they do not stay beside the ones a
 * rollback puts back. Returns those that are still there.
 */
export async function removeNewCloudflareMx(
	env: CloudflareEnv,
	zoneId: string,
	{ hostname, before }: { hostname: string; before: string[] },
): Promise<CfDnsRecord[]> {
	const left: CfDnsRecord[] = [];
	for (const record of await listMxRecords(env, zoneId, hostname)) {
		if (!record.id || !isCloudflareEmailRoutingMx(record) || before.includes(record.id)) continue;
		try {
			await deleteDnsRecord(env, zoneId, record.id);
		} catch (error) {
			console.warn("removeNewCloudflareMx: could not remove an MX record", error);
			left.push(record);
		}
	}
	return left;
}

/** Puts deleted records back, each on its own, and returns the ones that are not there afterwards. */
export async function restoreMxRecords(
	env: CloudflareEnv,
	zoneId: string,
	records: CfDnsRecord[],
): Promise<CfDnsRecord[]> {
	const lost: CfDnsRecord[] = [];
	for (const record of records) {
		try {
			await createDnsRecord(env, zoneId, toCreateInput(record));
		} catch (error) {
			console.warn("restoreMxRecords: could not put an MX record back", error);
			lost.push(record);
		}
	}
	if (lost.length === 0) return lost;
	// Refused or unanswered does not mean absent: one whose delete never happened is a duplicate to Cloudflare.
	const now = await listMxRecords(env, zoneId, lost[0].name ?? "").catch(() => []);
	return lost.filter(
		(record) => !now.some((item) => item.content === record.content && item.priority === record.priority),
	);
}
