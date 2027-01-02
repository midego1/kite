const ok = (result) => Response.json({ success: true, errors: [], result });
const refuse = (status, code, message) =>
	Response.json({ success: false, errors: [{ code, message }], result: null }, { status });

const isForeignMx = (record) => !/\.mx\.cloudflare\.net\.?$/i.test(record.content);

/**
 * Stands in for the Cloudflare API calls that list zones and set a domain up, in place of `fetch` for one test. It
 * keeps MX records, Email Routing (`routing` names the zones that have it on), any kind of catch-all (none answers 404)
 * and the sending subdomains per zone, and refuses what Cloudflare
 * refuses: routing (2008) and sending (2036) while another mail service's MX records are there. `before(call)` runs
 * ahead of each call: what it returns is the answer, and it can change the state as somebody else would.
 */
export function fakeCloudflareZones(t, { zones = [], mx = [], routing: routed = [], catchAll = {}, rules = [] } = {}) {
	const state = {
		zones,
		mx: mx.map((record, index) => ({ id: `mx-${index + 1}`, type: "MX", ttl: 1, ...record })),
		routing: new Set(routed),
		/** The catch-all per zone id, and the other rules, which every zone here shares. */
		catchAll: { ...catchAll },
		rules: [...rules],
		sending: [],
		calls: [],
		before: () => undefined,
	};
	let nextId = 100;
	const foreign = (name) => state.mx.filter((record) => record.name === name && isForeignMx(record));

	function dnsRecords(method, url, recordId, body) {
		if (method === "GET") return ok(state.mx.filter((record) => record.name === url.searchParams.get("name")));
		if (method === "DELETE") {
			state.mx = state.mx.filter((record) => record.id !== recordId);
			return ok({ id: recordId });
		}
		const record = { id: `mx-${nextId++}`, ...body };
		state.mx.push(record);
		return ok(record);
	}

	function routing(method, zone, rest, body) {
		if (rest === "/rules/catch_all") {
			if (method === "PUT") state.catchAll[zone.id] = body;
			const rule = state.catchAll[zone.id];
			return rule ? ok(rule) : refuse(404, 2020, "Rule not found");
		}
		const ruleId = rest.match(/^\/rules\/(.+)$/)?.[1];
		if (ruleId) {
			const index = state.rules.findIndex((rule) => rule.id === ruleId);
			if (index < 0) return refuse(404, 2020, "Rule not found");
			if (method === "PUT") state.rules[index] = { id: ruleId, ...body };
			if (method === "DELETE") return ok(state.rules.splice(index, 1)[0]);
			return ok(state.rules[index]);
		}
		if (rest.startsWith("/rules")) {
			if (method === "POST") state.rules.push({ id: `rule-${nextId++}`, ...body });
			return ok(method === "POST" ? state.rules.at(-1) : state.rules);
		}
		if (rest === "") return ok({ enabled: state.routing.has(zone.id) });
		if (method === "GET") return ok({ record: [], errors: [] });
		if (method === "DELETE") {
			state.routing.delete(zone.id);
			// As Cloudflare does: the records it added to the root domain go, those of a subdomain are left.
			state.mx = state.mx.filter((record) => record.name !== zone.name || isForeignMx(record));
			return ok({});
		}
		const name = body?.name ?? zone.name;
		if (foreign(name).length > 0) return refuse(400, 2008, "Existing MX records");
		state.routing.add(zone.id);
		state.mx.push({ id: `mx-${nextId++}`, type: "MX", name, content: "route1.mx.cloudflare.net", priority: 10 });
		return ok({ enabled: true, status: "ready" });
	}

	function sendingSubdomains(method, body) {
		if (method === "GET") return ok(state.sending);
		if (foreign(body.name).length > 0) return refuse(401, 2036, "Unauthorized");
		const subdomain = { tag: `tag-${nextId++}`, name: body.name, enabled: true };
		state.sending.push(subdomain);
		return ok(subdomain);
	}

	function respond(method, url, body) {
		const path = url.pathname.replace("/client/v4", "");
		if (path === "/zones") {
			const name = url.searchParams.get("name");
			if (name) return ok(state.zones.filter((zone) => zone.name === name && zone.status === "active"));
			const size = Number(url.searchParams.get("per_page"));
			const from = (Number(url.searchParams.get("page")) - 1) * size;
			return ok(state.zones.slice(from, from + size));
		}
		const [, zoneId, rest = ""] = path.match(/^\/zones\/([^/]+)(\/.*)?$/) ?? [];
		const zone = state.zones.find((item) => item.id === zoneId);
		if (!zone) return refuse(404, 7003, "Unknown zone");
		if (!rest) return ok({ id: zone.id, name: zone.name });
		const record = rest.match(/^\/dns_records(?:\/(.+))?$/);
		if (record) return dnsRecords(method, url, record[1], body);
		if (rest.startsWith("/email/routing/dns")) return routing(method, zone, "/dns", body);
		if (rest.startsWith("/email/routing")) return routing(method, zone, rest.slice("/email/routing".length), body);
		if (rest.startsWith("/email/sending/subdomains")) {
			const tag = rest.slice("/email/sending/subdomains/".length);
			if (!tag) return sendingSubdomains(method, body);
			if (method !== "DELETE") return ok([]);
			state.sending = state.sending.filter((item) => item.tag !== tag);
			return ok({});
		}
		return refuse(404, 7000, `Nothing at ${rest}`);
	}

	const realFetch = globalThis.fetch;
	globalThis.fetch = async (input, init = {}) => {
		const url = new URL(String(input));
		if (url.origin !== "https://api.cloudflare.com") throw new Error(`Unexpected request to ${url.origin}`);
		init.signal?.throwIfAborted();
		const call = {
			method: init.method ?? "GET",
			path: url.pathname.replace("/client/v4", ""),
			query: url.searchParams,
			body: init.body ? JSON.parse(init.body) : undefined,
		};
		state.calls.push(call);
		return state.before(call, state) ?? respond(call.method, url, call.body);
	};
	t.after(() => {
		globalThis.fetch = realFetch;
	});
	return state;
}

/** The calls that change something at Cloudflare. */
export const changes = (state) =>
	state.calls.filter((call) => call.method !== "GET").map((call) => `${call.method} ${call.path}`);

/** A catch-all or, with an address, a rule for that address. */
export const routingRule = (actions, { address, enabled = true, name = "Set by hand" } = {}) => ({
	name,
	enabled,
	actions,
	matchers: [address ? { type: "literal", field: "to", value: address } : { type: "all" }],
});

/** The MX records on a name, as a person reads them. */
export const mxOf = (state, name) =>
	state.mx
		.filter((record) => record.name === name)
		.map((record) => `${record.priority} ${record.content}`)
		.sort();

export { refuse };
