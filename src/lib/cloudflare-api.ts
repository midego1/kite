import type {
	CfDnsRecord,
	CfEmailRoutingRule,
	CfEmailRoutingRuleChange,
	CfResponse,
	CfSendingSubdomain,
	CfZone,
} from "@/lib/cloudflare-api.types";
import {
	formatCloudflareError,
	getCloudflareAuth,
	getCloudflareAuthHeaders,
	getCloudflareAuthHint,
	getEmailWorkerName,
	goesElsewhere,
	kiteWorkerNames,
	LEGACY_EMAIL_WORKER_NAMES,
	renameRouteForWorker,
} from "@/lib/cloudflare-api-utils";
import { CloudflareApiError } from "@/lib/cloudflare-api-error";
import { getZoneLookupCandidates } from "@/lib/domains/utils";
export type { CfDnsRecord } from "@/lib/cloudflare-api.types";

export async function cfRequest<T>(env: CloudflareEnv, path: string, init?: RequestInit): Promise<T> {
	const auth = getCloudflareAuth(env);
	const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
		...init,
		headers: {
			...getCloudflareAuthHeaders(auth),
			"Content-Type": "application/json",
			...(init?.headers ?? {}),
		},
	});
	const json = (await res.json()) as CfResponse<T>;

	if (!json.success) {
		throw new CloudflareApiError(
			`${formatCloudflareError(path, res.status, res.statusText, json.errors ?? [])}${getCloudflareAuthHint(json.errors ?? [], path)}`,
			res.status,
			path,
			json.errors ?? [],
		);
	}
	return json.result;
}

export async function getZone(env: CloudflareEnv, zoneId: string): Promise<{ id: string; name: string }> {
	return cfRequest<{ id: string; name: string }>(env, `/zones/${zoneId}`);
}

const ZONES_PER_PAGE = 50;
const ZONE_PAGE_LIMIT = 40;
/** As many zones as `listZones` reads; an account with more has zones that are not in the list. */
export const ZONE_LIST_LIMIT = ZONES_PER_PAGE * ZONE_PAGE_LIMIT;

/** Every zone the credentials can read, whatever its status, up to `ZONE_LIST_LIMIT`. */
export async function listZones(env: CloudflareEnv, signal?: AbortSignal): Promise<CfZone[]> {
	const zones: CfZone[] = [];
	for (let page = 1; page <= ZONE_PAGE_LIMIT; page += 1) {
		const batch = await cfRequest<CfZone[]>(env, `/zones?page=${page}&per_page=${ZONES_PER_PAGE}`, { signal });
		zones.push(...(batch ?? []).map(({ id, name, status }) => ({ id, name, status })));
		if (!batch || batch.length < ZONES_PER_PAGE) break;
	}
	return zones;
}

export async function findZoneByHostname(
	env: CloudflareEnv,
	hostname: string,
): Promise<{ id: string; name: string } | null> {
	for (const candidate of getZoneLookupCandidates(hostname)) {
		const zones = await cfRequest<{ id: string; name: string }[]>(
			env,
			`/zones?name=${encodeURIComponent(candidate)}&status=active`,
		);
		const zone = zones.find((z) => z.name === candidate);
		if (zone) return zone;
	}

	return null;
}

export async function getEmailRoutingDns(
	env: CloudflareEnv,
	zoneId: string,
): Promise<{ records: CfDnsRecord[]; missing: CfDnsRecord[] }> {
	const result = await cfRequest<{
		record?: CfDnsRecord[];
		errors?: { missing?: CfDnsRecord }[];
	}>(env, `/zones/${zoneId}/email/routing/dns`);
	return {
		records: result.record ?? [],
		missing: (result.errors ?? []).map((e) => e.missing).filter(Boolean) as CfDnsRecord[],
	};
}

export async function enableEmailRouting(env: CloudflareEnv, zoneId: string, hostname?: string) {
	return cfRequest<{ status?: string; enabled?: boolean }>(env, `/zones/${zoneId}/email/routing/dns`, {
		method: "POST",
		...(hostname ? { body: JSON.stringify({ name: hostname }) } : {}),
	});
}

export async function disableEmailRouting(env: CloudflareEnv, zoneId: string) {
	return cfRequest<unknown>(env, `/zones/${zoneId}/email/routing/dns`, {
		method: "DELETE",
	});
}

export async function listSendingSubdomains(env: CloudflareEnv, zoneId: string) {
	return cfRequest<CfSendingSubdomain[]>(env, `/zones/${zoneId}/email/sending/subdomains`);
}

export async function createSendingSubdomain(env: CloudflareEnv, zoneId: string, hostname: string) {
	return cfRequest<{ tag: string; name: string; enabled: boolean }>(env, `/zones/${zoneId}/email/sending/subdomains`, {
		method: "POST",
		body: JSON.stringify({ name: hostname }),
	});
}

export async function deleteSendingSubdomain(env: CloudflareEnv, zoneId: string, subdomainTag: string) {
	return cfRequest<unknown>(env, `/zones/${zoneId}/email/sending/subdomains/${subdomainTag}`, { method: "DELETE" });
}

export async function getSendingSubdomainDns(
	env: CloudflareEnv,
	zoneId: string,
	subdomainTag: string,
): Promise<CfDnsRecord[]> {
	return cfRequest<CfDnsRecord[]>(env, `/zones/${zoneId}/email/sending/subdomains/${subdomainTag}/dns`);
}

export async function getEmailRoutingSettings(env: CloudflareEnv, zoneId: string) {
	return cfRequest<{ enabled?: boolean; status?: string; name?: string }>(env, `/zones/${zoneId}/email/routing`);
}

const ROUTING_RULES_PER_PAGE = 50;
const ROUTING_RULE_PAGE_LIMIT = 40;

export async function listEmailRoutingRules(env: CloudflareEnv, zoneId: string) {
	const rules: CfEmailRoutingRule[] = [];
	for (let page = 1; page <= ROUTING_RULE_PAGE_LIMIT; page += 1) {
		const batch = await cfRequest<CfEmailRoutingRule[]>(
			env,
			`/zones/${zoneId}/email/routing/rules?page=${page}&per_page=${ROUTING_RULES_PER_PAGE}`,
		);
		rules.push(...(batch ?? []));
		if (!batch || batch.length < ROUTING_RULES_PER_PAGE) break;
	}
	return rules;
}

export async function deleteEmailRoutingRule(env: CloudflareEnv, zoneId: string, ruleId: string) {
	return cfRequest<unknown>(env, `/zones/${zoneId}/email/routing/rules/${ruleId}`, { method: "DELETE" });
}

export async function createEmailRoutingRuleToWorker(env: CloudflareEnv, zoneId: string, address: string) {
	const workerName = getEmailWorkerName();
	return cfRequest<CfEmailRoutingRule>(env, `/zones/${zoneId}/email/routing/rules`, {
		method: "POST",
		body: JSON.stringify({
			actions: [{ type: "worker", value: [workerName] }],
			enabled: true,
			matchers: [{ type: "literal", field: "to", value: address }],
			name: `Route ${address} to ${workerName}`,
		}),
	});
}

function sendsToWorker(rule: CfEmailRoutingRule, workerNames: readonly string[]): boolean {
	return !!rule.actions?.some(
		(action) =>
			action.type === "worker" &&
			(action.value?.length ? action.value.some((value) => workerNames.includes(value)) : true),
	);
}

function isRuleForAddress(rule: CfEmailRoutingRule, normalizedAddress: string): boolean {
	return !!rule.matchers?.some(
		(matcher) =>
			matcher.type === "literal" && matcher.field === "to" && matcher.value?.toLowerCase() === normalizedAddress,
	);
}

/** Which of `addresses` have no rule of their own in the zone that is on and goes to this Worker. */
export async function addressesWithoutWorkerRule(
	env: CloudflareEnv,
	zoneId: string,
	addresses: string[],
): Promise<string[]> {
	const workerName = getEmailWorkerName();
	const working = (await listEmailRoutingRules(env, zoneId)).filter(
		(rule) => rule.enabled && sendsToWorker(rule, [workerName]),
	);
	return addresses.filter(
		(address) => !working.some((rule) => isWorkerRouteForAddress(rule, address.toLowerCase(), workerName)),
	);
}

function isWorkerRouteForAddress(rule: CfEmailRoutingRule, normalizedAddress: string, workerName: string): boolean {
	return Boolean(
		isRuleForAddress(rule, normalizedAddress) && sendsToWorker(rule, [workerName, ...LEGACY_EMAIL_WORKER_NAMES]),
	);
}

/** The rules that bring mail for `address` to Kite. */
export async function findEmailRoutingRulesForAddress(env: CloudflareEnv, zoneId: string, address: string) {
	const normalized = address.toLowerCase();
	const workerName = getEmailWorkerName();
	return (await listEmailRoutingRules(env, zoneId)).filter((rule) =>
		isWorkerRouteForAddress(rule, normalized, workerName),
	);
}

/** Cloudflare itself said no. A lost or unreadable answer, or a server error, leaves open whether it did the work. */
function isClearRefusal(error: unknown): boolean {
	return error instanceof CloudflareApiError && error.status < 500;
}

/** No rule was made: an enabled one already sends the address's mail elsewhere, and it stays. */
export class RoutedElsewhereError extends Error {
	constructor(readonly address: string) {
		super(`A rule in Cloudflare Email Routing already sends the mail of ${address} elsewhere`);
		this.name = "RoutedElsewhereError";
	}
}

/**
 * Makes the rule that brings `address` to Kite, or repairs its own. With `keep`, an address whose mail an enabled rule
 * sends elsewhere gets no second one (RoutedElsewhereError): Cloudflare runs only one of two, and not always ours.
 * `keep.newDomain` also counts an earlier Worker name as elsewhere.
 */
export async function ensureEmailRoutingRuleToWorker(
	env: CloudflareEnv,
	zoneId: string,
	address: string,
	changes?: CfEmailRoutingRuleChange[],
	keep?: { newDomain: boolean },
) {
	if (zoneId === "manual") return;
	const normalized = address.toLowerCase();
	const workerName = getEmailWorkerName();
	const rules = await listEmailRoutingRules(env, zoneId);
	const existing = rules.find((rule) => isWorkerRouteForAddress(rule, normalized, workerName));

	const current = rules.find(
		(rule) => rule.enabled && isRuleForAddress(rule, normalized) && sendsToWorker(rule, [workerName]),
	);
	if (current) return current;
	if (keep) {
		const workers = kiteWorkerNames(env, { earlier: !keep.newDomain });
		if (rules.some((rule) => isRuleForAddress(rule, normalized) && goesElsewhere(rule, workers)))
			throw new RoutedElsewhereError(normalized);
	}
	if (existing?.id) {
		changes?.push({ zoneId, address: normalized, ruleId: existing.id, previous: existing });
		return cfRequest<CfEmailRoutingRule>(env, `/zones/${zoneId}/email/routing/rules/${existing.id}`, {
			method: "PUT",
			body: JSON.stringify({
				actions: [{ type: "worker", value: [workerName] }],
				enabled: true,
				matchers: [{ type: "literal", field: "to", value: normalized }],
				name:
					renameRouteForWorker(existing.name, workerName, LEGACY_EMAIL_WORKER_NAMES) ??
					`Route ${normalized} to ${workerName}`,
				priority: existing.priority,
			}),
		});
	}

	try {
		const created = await createEmailRoutingRuleToWorker(env, zoneId, normalized);
		changes?.push({ zoneId, address: normalized, ruleId: created.id });
		return created;
	} catch (error) {
		if (!isClearRefusal(error)) changes?.push({ zoneId, address: normalized });
		throw error;
	}
}

/**
 * Undo only the rules created or re-enabled by a failed provisioning attempt. A change without a rule id is left
 * alone: the caller has to find out first what became of it (`undoRoutingChanges` in mailboxes/provision-routing.ts).
 */
export async function rollbackEmailRoutingRuleChanges(env: CloudflareEnv, changes: CfEmailRoutingRuleChange[]) {
	const results = await Promise.allSettled(
		changes.map(({ zoneId, ruleId, previous }) => {
			if (!ruleId) return;
			return previous
				? cfRequest(env, `/zones/${zoneId}/email/routing/rules/${ruleId}`, {
						method: "PUT",
						body: JSON.stringify({
							actions: previous.actions,
							enabled: previous.enabled,
							matchers: previous.matchers,
							name: previous.name,
							priority: previous.priority,
						}),
					})
				: deleteEmailRoutingRule(env, zoneId, ruleId);
		}),
	);
	const failures = results.filter((result) => result.status === "rejected");
	if (failures.length)
		throw new AggregateError(
			failures.map((result) => result.reason),
			"Unable to restore routing rules",
		);
}

export async function deleteEmailRoutingRuleForAddress(
	env: CloudflareEnv,
	zoneId: string,
	address: string,
): Promise<boolean> {
	if (zoneId === "manual") return false;
	const normalized = address.toLowerCase();
	const workerName = getEmailWorkerName();
	const rules = await listEmailRoutingRules(env, zoneId);
	const existing = rules.find((rule) => isWorkerRouteForAddress(rule, normalized, workerName));
	if (!existing?.id) return false;
	await deleteEmailRoutingRule(env, zoneId, existing.id);
	return true;
}
