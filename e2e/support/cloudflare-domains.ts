import type { Page, Route } from "@playwright/test";
import type { RoutingActionView, RulesElsewhere } from "../../src/lib/domains/catch-all-types";
import type { AvailableZonesResponse, CloudflareZoneView } from "../../src/lib/domains/available-types";

/**
 * Admin → Domains of an install with Cloudflare credentials. The e2e server has none, so the browser is told that DNS is
 * managed and every answer that would come from Cloudflare is made here: nothing reaches Cloudflare.
 */
export type FakeCloudflareDomains = {
	/** What `GET /api/domains/available` answers; a function may take its time or refuse. */
	list: AvailableZonesResponse | ((route: Route) => Promise<void>);
	/** How often the list was asked for. */
	lookups: number;
	/** The names that were checked in the dialog. */
	checked: string[];
	/** The bodies of every `POST /api/domains`. */
	adds: Record<string, unknown>[];
	/** Old rules the check names, for a domain whose Email Routing is off. */
	wakingRules?: RulesElsewhere;
	/** Answers an add; without it the add works and the name is connected. */
	onAdd?: (body: Record<string, unknown>, route: Route) => Promise<void>;
};

export const cloudflareZone = (
	name: string,
	state: CloudflareZoneView["state"] = "available",
	subdomains: string[] = [],
): CloudflareZoneView => ({ id: `zone-${name}`, name, state, subdomains });

export const zoneList = (...zones: CloudflareZoneView[]): Extract<AvailableZonesResponse, { available: true }> => ({
	available: true,
	zones,
	truncated: false,
});

/** A refused add: the domain's catch-all sends mail elsewhere, and one address has a rule of its own. */
export const catchAllConflict = (catchAll: RoutingActionView[], zoneName = "bakery.example") => ({
	error: `${zoneName} already has a catch-all in Cloudflare Email Routing.`,
	code: "CATCH_ALL_CONFLICT",
	zone: zoneName,
	catchAll,
	...ruleElsewhere(zoneName),
});

/** One address of the domain whose own rule forwards its mail elsewhere. */
export const ruleElsewhere = (zoneName = "bakery.example"): RulesElsewhere => ({
	rules: [{ address: `info@${zoneName}`, actions: [{ type: "forward", value: ["team@example.net"] }] }],
	moreRules: 0,
});

export async function fakeCloudflareDomains(
	page: Page,
	list: FakeCloudflareDomains["list"],
): Promise<FakeCloudflareDomains> {
	const state: FakeCloudflareDomains = { list, lookups: 0, checked: [], adds: [] };
	// The server is asked once: a later check could still be on its way to it when the test ends.
	let session: Record<string, unknown> | null = null;
	await page.route("**/api/auth/me", async (route) => {
		session ??= (await (await route.fetch()).json()) as Record<string, unknown>;
		await route.fulfill({ json: { ...session, managesDns: true } });
	});
	await page.route("**/api/domains/available", async (route) => {
		state.lookups += 1;
		await (typeof state.list === "function" ? state.list(route) : route.fulfill({ json: state.list }));
	});
	await page.route("**/api/domains/check", async (route) => {
		const { hostname } = route.request().postDataJSON() as { hostname: string };
		state.checked.push(hostname);
		await route.fulfill({
			json: {
				ok: true,
				domain: {
					hostname,
					zone: { id: `zone-${hostname}`, name: hostname },
					wakingRules: state.wakingRules,
				},
			},
		});
	});
	await page.route(/\/api\/domains(?:\?.*)?$/, async (route) => {
		if (route.request().method() !== "POST") return route.fallback();
		const body = route.request().postDataJSON() as Record<string, unknown>;
		state.adds.push(body);
		await (state.onAdd ? state.onAdd(body, route) : route.fulfill({ json: { id: "dom-demo" } }));
	});
	return state;
}

/**
 * Shows every connected domain as set up on Cloudflare with its DNS records in place, which no domain of the e2e server
 * is. The names in `added` are shown as connected too; a test adds to them when its add went through.
 */
export async function showDomainsSetUp(page: Page, added: string[] = []): Promise<void> {
	const setUp = {
		status: "active",
		dnsSkipped: false,
		routingEnabled: true,
		sendingEnabled: true,
		sendingProvider: "cloudflare",
		receivingProvider: "cloudflare",
	};
	const healthy = {
		routing: { configured: true, missing: [] },
		sending: { configured: true, records: [] },
		auth: { mx: "ok", spf: "ok", dkim: "ok", dmarc: "ok" },
	};
	await page.route(/\/api\/domains(?:\?.*)?$/, async (route) => {
		if (route.request().method() !== "GET") return route.fallback();
		const body = (await (await route.fetch()).json()) as { domains: { id: string }[]; dns?: object };
		const domains = [
			...body.domains.map((domain) => ({ ...domain, ...setUp })),
			...added.map((hostname) => ({ id: `dom-${hostname}`, hostname, zoneId: `zone-${hostname}`, ...setUp })),
		];
		const dns = body.dns && Object.fromEntries(domains.map(({ id }) => [id, healthy]));
		await route.fulfill({ json: { domains, dns } });
	});
}
