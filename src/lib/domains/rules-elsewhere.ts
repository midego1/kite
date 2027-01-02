import { getEmailRoutingSettings, listEmailRoutingRules } from "@/lib/cloudflare-api";
import { kiteWorkerNames } from "@/lib/cloudflare-api-utils";
import type { RulesElsewhere } from "./catch-all-types";
import { rulesBeforeKite } from "./catch-all-utils";

/**
 * The rules that send mail for addresses on `hostname` elsewhere and stay, with those for Kite's own mailboxes
 * (`first`) ahead. Null when Cloudflare does not give the rules: then nobody knows, and the person is told that.
 */
export async function readRulesElsewhere(
	env: CloudflareEnv,
	zoneId: string,
	hostname: string,
	first: readonly string[] = [],
): Promise<RulesElsewhere | null> {
	try {
		return rulesBeforeKite(await listEmailRoutingRules(env, zoneId), hostname, kiteWorkerNames(env), first);
	} catch (error) {
		console.warn("Could not read the Email Routing rules of an added domain", error);
		return null;
	}
}

/**
 * The rules that work again once adding `hostname` turns Email Routing on, to be said before the add. Undefined when
 * there are none, when it is on already, or when Cloudflare does not tell: the add's answer names them in any case.
 */
export async function rulesThatWake(
	env: CloudflareEnv,
	zoneId: string,
	hostname: string,
): Promise<RulesElsewhere | undefined> {
	const settings = await getEmailRoutingSettings(env, zoneId).catch(() => null);
	if (settings?.enabled !== false) return;
	const found = await readRulesElsewhere(env, zoneId, hostname);
	return found?.rules.length ? found : undefined;
}
