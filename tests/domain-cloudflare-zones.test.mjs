import assert from "node:assert/strict";
import test from "node:test";
import { domainInstall, loadDomainRoutes } from "./support/domain-routes.mjs";
import { changes, fakeCloudflareZones, refuse } from "./support/fake-cloudflare-zones.mjs";

/** `GET /api/domains/available`: the Cloudflare account's zones that Kite can add, against a fake Cloudflare API. */
const kite = await loadDomainRoutes();

const zone = (name, status = "active") => ({ id: `zone-${name}`, name, status, account: { id: "acc", name: "Demo" } });
const many = (count) => Array.from({ length: count }, (_, index) => zone(`d${String(index).padStart(4, "0")}.example`));
const byName = (body) => Object.fromEntries(body.zones.map((item) => [item.name, item]));

test("the whole list gets 20 seconds: a Cloudflare that is slower ends in an answer, not in a page that waits", async (t) => {
	const cloudflare = fakeCloudflareZones(t, { zones: many(120) });
	const { call } = await domainInstall(t, kite);
	const limit = new AbortController();
	const asked = t.mock.method(AbortSignal, "timeout", () => limit.signal);
	// It runs out while the first page is on its way.
	cloudflare.before = () => void limit.abort(new DOMException("Too slow", "TimeoutError"));
	const { status, body } = await call(kite.available, "owner");
	assert.equal(status, 502);
	assert.equal(body.code, "ZONES_FAILED");
	assert.deepEqual(asked.mock.calls[0].arguments, [20_000]);
	assert.equal(cloudflare.calls.length, 1);
});

test("listZones reads every page and gives id, name and status only", async (t) => {
	const cloudflare = fakeCloudflareZones(t, { zones: many(120) });
	const zones = await kite.listZones({ CF_TOKEN: "token" });
	assert.equal(zones.length, 120);
	assert.deepEqual(zones[0], { id: "zone-d0000.example", name: "d0000.example", status: "active" });
	assert.deepEqual(
		cloudflare.calls.map((call) => `${call.query.get("page")}/${call.query.get("per_page")}`),
		["1/50", "2/50", "3/50"],
	);
});

test("listZones asks once more after a last page that is full, and stops at its page cap", async (t) => {
	const cloudflare = fakeCloudflareZones(t, { zones: many(50) });
	assert.equal((await kite.listZones({ CF_TOKEN: "token" })).length, 50);
	assert.equal(cloudflare.calls.length, 2);

	cloudflare.zones = many(kite.ZONE_LIST_LIMIT + 75);
	cloudflare.calls.length = 0;
	assert.equal((await kite.listZones({ CF_TOKEN: "token" })).length, kite.ZONE_LIST_LIMIT);
	assert.equal(cloudflare.calls.length, 40);
});

test("each zone comes with its state, and a zone of which only a subdomain is added stays available", async (t) => {
	const cloudflare = fakeCloudflareZones(t, {
		zones: [
			zone("free.example"),
			zone("added.example"),
			zone("manual.example"),
			zone("partly.example"),
			zone("new.example", "pending"),
			zone("moved.example", "moved"),
			zone("samezone.example"),
			zone("parent.example"),
			zone("child.above.example"),
			zone("claimednew.example", "pending"),
		],
	});
	const { call } = await domainInstall(t, kite, {
		domains: [
			{ hostname: "added.example", zoneId: "zone-added.example" },
			{ hostname: "manual.example" },
			{ hostname: "mail.partly.example", zoneId: "zone-partly.example" },
			{ hostname: "eu.mail.partly.example", zoneId: "zone-partly.example" },
			{ hostname: "notpartly.example" },
			{ userId: "other", hostname: "hidden.samezone.example", zoneId: "zone-samezone.example" },
			{ userId: "other", hostname: "secret.parent.example" },
			{ userId: "other", hostname: "above.example" },
			{ userId: "other", hostname: "claimednew.example" },
		],
	});
	const { status, headers, body, text } = await call(kite.available, "owner");
	assert.equal(status, 200);
	assert.equal(headers.get("cache-control"), "no-store");
	assert.equal(body.available, true);
	assert.equal(body.truncated, false);
	const zones = byName(body);
	assert.deepEqual(Object.fromEntries(Object.values(zones).map((item) => [item.name, item.state])), {
		"added.example": "added",
		"child.above.example": "unavailable",
		"claimednew.example": "unavailable",
		"free.example": "available",
		"manual.example": "added",
		"moved.example": "pending",
		"new.example": "pending",
		"parent.example": "unavailable",
		"partly.example": "available",
		"samezone.example": "unavailable",
	});
	assert.deepEqual(zones["partly.example"].subdomains, ["eu.mail.partly.example", "mail.partly.example"]);
	assert.deepEqual(zones["free.example"].subdomains, []);

	// Nothing about the other account, its domains, the Cloudflare account or the token.
	assert.doesNotMatch(text, /other|hidden|secret|Demo|"acc"/);
	assert.deepEqual(Object.keys(zones["parent.example"]).sort(), ["id", "name", "state", "subdomains"]);
	assert.deepEqual(zones["parent.example"].subdomains, []);
	assert.deepEqual(changes(cloudflare), [], "looking changes nothing");
});

test("what is available is what that account can really add", async (t) => {
	fakeCloudflareZones(t, { zones: [zone("one.example"), zone("two.example"), zone("free.example")] });
	const { call } = await domainInstall(t, kite, {
		domains: [
			{ hostname: "one.example", zoneId: "zone-one.example" },
			{ hostname: "mail.two.example", zoneId: "zone-two.example" },
		],
	});
	const states = async (who) => (await call(kite.available, who)).body.zones.map((item) => item.state);
	// free, one, two
	assert.deepEqual(await states("owner"), ["available", "added", "available"]);
	assert.deepEqual(await states("other"), ["available", "unavailable", "unavailable"]);
	// A helper sees the owner's domains, but adds as themselves, which is refused next to one of the owner's.
	assert.deepEqual(await states("helper"), ["available", "added", "unavailable"]);
	const refused = await call(kite.add, "helper", { hostname: "two.example", sendingProvider: "none" });
	assert.equal(refused.status, 400);
	assert.match(refused.body.error, /another account/);
});

test("only a signed-in domain manager may see the list", async (t) => {
	const cloudflare = fakeCloudflareZones(t, { zones: [zone("free.example")] });
	const { call } = await domainInstall(t, kite);
	assert.equal((await call(kite.available, null)).status, 401);
	for (const who of ["member", "plain"]) {
		const { status, body } = await call(kite.available, who);
		assert.equal(status, 403, who);
		assert.equal(body.zones, undefined);
	}
	assert.deepEqual(cloudflare.calls, [], "Cloudflare is not asked for somebody who may not see the answer");
});

test("without Cloudflare credentials nothing is asked", async (t) => {
	const cloudflare = fakeCloudflareZones(t, { zones: [zone("free.example")] });
	const { call } = await domainInstall(t, kite, { env: { CF_TOKEN: " " } });
	const { status, body, headers } = await call(kite.available, "owner");
	assert.equal(status, 200);
	assert.deepEqual(body, { available: false });
	assert.equal(headers.get("cache-control"), "no-store");
	assert.deepEqual(cloudflare.calls, []);
});

test("lookups are limited per person, and a limiter that fails lets them through", async (t) => {
	const cloudflare = fakeCloudflareZones(t, { zones: [] });
	const keys = [];
	let limit = async ({ key }) => {
		keys.push(key);
		return { success: false };
	};
	const { call } = await domainInstall(t, kite, { env: { LOGIN_RATE_LIMIT: { limit: (input) => limit(input) } } });
	const refused = await call(kite.available, "owner");
	assert.equal(refused.status, 429);
	assert.equal(refused.headers.get("cache-control"), "no-store");
	assert.deepEqual(keys, ["domains-available:owner"]);
	assert.deepEqual(cloudflare.calls, []);

	limit = async () => {
		throw new Error("limiter down");
	};
	assert.equal((await call(kite.available, "owner")).status, 200);
});

test("a refused token and a failing Cloudflare are told apart, and neither shows nor logs the token", async (t) => {
	const cloudflare = fakeCloudflareZones(t, { zones: many(60) });
	const { call } = await domainInstall(t, kite);
	const lines = [];
	for (const method of ["log", "warn", "error"])
		t.mock.method(console, method, (...args) => lines.push(args.join(" ")));

	const cases = [
		[() => refuse(403, 9109, "Unauthorized to access requested resource: secret-token-value"), "ZONES_FORBIDDEN"],
		[() => refuse(400, 10000, "Authentication error"), "ZONES_FORBIDDEN"],
		[() => refuse(429, 971, "Please wait"), "ZONES_FAILED"],
		[() => new Response("<html>Bad gateway</html>", { status: 502 }), "ZONES_FAILED"],
		[
			() => {
				throw new TypeError("fetch failed");
			},
			"ZONES_FAILED",
		],
		// A list that breaks off is not shown as if it were whole.
		[(request) => (request.query.get("page") === "2" ? refuse(500, 1, "Broken") : undefined), "ZONES_FAILED"],
	];
	for (const [before, code] of cases) {
		cloudflare.before = before;
		const { status, body, text, headers } = await call(kite.available, "owner");
		assert.equal(status, 502);
		assert.equal(body.code, code);
		assert.equal(body.zones, undefined);
		assert.equal(headers.get("cache-control"), "no-store");
		assert.doesNotMatch(text, /secret-token-value/);
	}
	assert.ok(lines.some((line) => line.includes("domains.zone_list_failed")));
	assert.doesNotMatch(lines.join("\n"), /secret-token-value/);
});

test("the page lists what can be added first, searches names and subdomains, and says why a zone cannot be added", () => {
	const view = (name, state, subdomains = []) => ({ id: name, name, state, subdomains });
	const zones = [
		view("a.example", "unavailable"),
		view("b.example", "added"),
		view("c.example", "pending"),
		view("d.example", "available", ["mail.d.example"]),
		view("e.example", "available"),
	];
	const listed = kite.zonesNotAdded(zones);
	assert.deepEqual(
		listed.map((item) => item.name),
		["d.example", "e.example", "c.example", "a.example"],
	);
	assert.deepEqual(
		kite.searchZones(listed, " MAIL ").map((item) => item.name),
		["d.example"],
	);
	assert.equal(kite.searchZones(listed, "").length, 4);
	assert.deepEqual(listed.map(kite.zoneNote), [
		"Already in Kite: mail.d.example",
		null,
		"Not active in Cloudflare yet",
		"In use by another Kite account",
	]);
});
