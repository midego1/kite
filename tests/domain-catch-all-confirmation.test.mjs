import assert from "node:assert/strict";
import test from "node:test";
import { domainInstall, loadDomainRoutes } from "./support/domain-routes.mjs";
import { changes, fakeCloudflareZones, mxOf, refuse, routingRule } from "./support/fake-cloudflare-zones.mjs";

/**
 * Adding a domain whose Email Routing already sends mail elsewhere through its catch-all: the server says what it does
 * and replaces it only once exactly that was confirmed. Against a fake Cloudflare API.
 */
const kite = await loadDomainRoutes();

const NAME = "shop.example";
const ADD = { hostname: NAME, enableRouting: true, sendingProvider: "cloudflare", receivingProvider: "cloudflare" };
const FORWARD = [{ type: "forward", value: ["Orders@old.example.net"] }];
const WORKER = [{ type: "worker", value: ["ticket-worker"] }];
/** A name of an earlier release: on a domain that is new here it can be another install that still runs. */
const EARLIER = [{ type: "worker", value: ["mailflare"] }];
const KITE = [{ type: "worker", value: ["kite"] }];
const DROP = [{ type: "drop" }];

async function setup(t, catchAll, options = {}) {
	const cloudflare = fakeCloudflareZones(t, {
		zones: [{ id: "zone-1", name: NAME, status: "active" }],
		mx: [{ name: NAME, content: "route1.mx.cloudflare.net", priority: 10 }],
		routing: ["zone-1"],
		catchAll: catchAll ? { "zone-1": catchAll } : {},
		...options,
	});
	return { cloudflare, ...(await domainInstall(t, kite)) };
}
const actionsNow = (cloudflare) => cloudflare.catchAll["zone-1"]?.actions;

test("a catch-all in use is named and nothing is changed until exactly it is confirmed", async (t) => {
	for (const actions of [FORWARD, WORKER, EARLIER, [...WORKER, ...DROP]]) {
		const { cloudflare, call, hostnames } = await setup(t, routingRule(actions));
		const shown = actions.map((action) => ({ value: [], ...action }));
		for (const extra of [{}, { replaceMxRecords: true }, { confirmedCatchAll: [] }, { confirmedCatchAll: KITE }]) {
			const { status, body } = await call(kite.add, "owner", { ...ADD, ...extra });
			assert.equal(status, 409);
			assert.equal(body.code, "CATCH_ALL_CONFLICT");
			assert.equal(body.zone, NAME);
			assert.deepEqual(body.catchAll, shown);
		}
		assert.deepEqual(changes(cloudflare), []);
		assert.deepEqual(hostnames(), []);

		const { status, text } = await call(kite.add, "owner", { ...ADD, confirmedCatchAll: shown });
		assert.equal(status, 200, text);
		assert.deepEqual(actionsNow(cloudflare), KITE);
		assert.deepEqual(hostnames(), [NAME]);
	}
});

test("one that takes no mail away is replaced without a question", async (t) => {
	const quiet = [null, routingRule(DROP), routingRule(FORWARD, { enabled: false }), routingRule(KITE)];
	for (const rule of quiet) {
		const { cloudflare, call } = await setup(t, rule);
		const { status, text } = await call(kite.add, "owner", ADD);
		assert.equal(status, 200, text);
		assert.deepEqual(actionsNow(cloudflare), KITE);
	}
});

test("while Email Routing is off its catch-all gets no mail, so nothing is asked, and a rollback still keeps it", async (t) => {
	const old = routingRule(FORWARD);
	const { cloudflare, call } = await setup(t, old, { mx: [], routing: [] });
	cloudflare.before = (request) =>
		request.path.endsWith("/email/sending/subdomains") ? refuse(500, 1, "Broken") : undefined;
	assert.equal((await call(kite.add, "owner", ADD)).status, 400);
	assert.deepEqual(cloudflare.catchAll["zone-1"], old);
	assert.equal(cloudflare.routing.size, 0);
	assert.deepEqual(mxOf(cloudflare, NAME), []);

	cloudflare.before = () => undefined;
	assert.equal((await call(kite.add, "owner", ADD)).status, 200);
});

test("a catch-all that cannot be read stops the add before anything is changed", async (t) => {
	const { cloudflare, call, hostnames } = await setup(t, routingRule(FORWARD));
	cloudflare.before = (request) => (request.path.endsWith("/catch_all") ? refuse(403, 10000, "No") : undefined);
	const { status, body } = await call(kite.add, "owner", ADD);
	assert.equal(status, 400);
	assert.match(body.error, /catch-all of shop\.example .* could not be read, so the domain was not added/);
	assert.deepEqual(changes(cloudflare), []);
	assert.deepEqual(hostnames(), []);
});

test("one that changed is asked about again, also when it changes while the add runs", async (t) => {
	const { cloudflare, call, hostnames } = await setup(t, routingRule(WORKER));
	const first = await call(kite.add, "owner", { ...ADD, confirmedCatchAll: FORWARD });
	assert.equal(first.status, 409);
	assert.deepEqual(first.body.catchAll, WORKER);

	cloudflare.before = (request, state) => {
		if (request.method === "POST") state.catchAll["zone-1"] = routingRule(FORWARD);
	};
	const second = await call(kite.add, "owner", { ...ADD, confirmedCatchAll: WORKER });
	assert.equal(second.status, 409);
	assert.deepEqual(second.body.catchAll, FORWARD);
	assert.deepEqual(actionsNow(cloudflare), FORWARD);
	assert.deepEqual(hostnames(), []);
});

test("a later step that fails puts the catch-all back, or the answer says what it was", async (t) => {
	const old = routingRule(FORWARD);
	const { cloudflare, call } = await setup(t, old);
	let puts = 0;
	let refuseRestore = false;
	cloudflare.before = (request) => {
		if (request.path.endsWith("/email/sending/subdomains")) return refuse(500, 1, "Broken");
		if (request.method === "PUT" && ++puts === 2 && refuseRestore) return refuse(500, 1, "Broken");
	};
	const body = { ...ADD, confirmedCatchAll: FORWARD };
	assert.equal((await call(kite.add, "owner", body)).status, 400);
	assert.deepEqual(cloudflare.catchAll["zone-1"], old);

	puts = 0;
	refuseRestore = true;
	const logged = t.mock.method(console, "error", () => {});
	const failed = await call(kite.add, "owner", body);
	assert.match(failed.body.error, /could not be put back.*Forward to Orders@old\.example\.net/);
	assert.doesNotMatch(JSON.stringify(logged.mock.calls.map((entry) => entry.arguments)), /Orders/);
});

test("rules for single addresses stay, and those that keep mail from Kite are in the question", async (t) => {
	const rules = [
		routingRule(FORWARD, { address: "info@shop.example" }),
		routingRule(DROP, { address: "spam@shop.example" }),
		routingRule(KITE, { address: "sales@shop.example" }),
		routingRule(FORWARD, { address: "off@shop.example", enabled: false }),
		routingRule(FORWARD, { address: "info@mail.shop.example" }),
	];
	const { cloudflare, call } = await setup(t, routingRule(WORKER), { rules });
	const { body } = await call(kite.add, "owner", ADD);
	assert.deepEqual(body.rules, [
		{ address: "info@shop.example", actions: FORWARD },
		{ address: "spam@shop.example", actions: [{ type: "drop", value: [] }] },
	]);
	assert.equal(body.moreRules, 0);
	assert.equal((await call(kite.add, "owner", { ...ADD, confirmedCatchAll: WORKER })).status, 200);
	assert.deepEqual(cloudflare.rules, rules);

	const many = Array.from({ length: 23 }, (_, index) => routingRule(DROP, { address: `a${index}@shop.example` }));
	const found = kite.rulesBeforeKite(many, NAME);
	assert.equal(found.rules.length, 20);
	const question = kite.catchAllQuestion({ zone: NAME, catchAll: [{ type: "drop", value: [] }], ...found });
	assert.equal(question.rules.at(-1), "and 3 more");
});

test("a subdomain leaves the main domain's catch-all alone, and its mailboxes get a rule of their own", async (t) => {
	const old = routingRule(FORWARD);
	const { cloudflare, call, env } = await setup(t, old);
	const hostname = `kite.${NAME}`;
	const { status, text, body } = await call(kite.add, "owner", { ...ADD, hostname });
	assert.equal(status, 200, text);
	assert.deepEqual(cloudflare.catchAll["zone-1"], old);
	assert.deepEqual(mxOf(cloudflare, hostname), ["10 route1.mx.cloudflare.net"]);

	// What creating a mailbox there does: a literal rule, which Cloudflare has for subdomains and a catch-all it has not.
	env.DB.db
		.prepare(
			"INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mbx', 'owner', ?, 'hello', 1)",
		)
		.run(body.domain.id);
	await kite.ensureMailboxDomainRouting(env, kite.getDb(env), {
		id: "mbx",
		domainId: body.domain.id,
		localPart: "hello",
		useAllDomains: true,
	});
	assert.equal(cloudflare.rules.length, 1);
	assert.deepEqual(cloudflare.rules[0].actions, KITE);
	assert.equal(cloudflare.rules[0].enabled, true);
	assert.deepEqual(cloudflare.rules[0].matchers, [{ type: "literal", field: "to", value: `hello@${hostname}` }]);
});

test("an all-domains mailbox whose rule on a new subdomain is refused is named in the answer", async (t) => {
	const { cloudflare, call, env, hostnames } = await setup(t, routingRule(KITE));
	const { body } = await call(kite.add, "owner", ADD);
	const insert = env.DB.db.prepare(
		"INSERT INTO mailboxes (id, user_id, domain_id, local_part, use_all_domains, created_at) VALUES (?, 'owner', ?, ?, 1, 1)",
	);
	insert.run("mbx-1", body.domain.id, "hello");
	insert.run("mbx-2", body.domain.id, "sales");
	t.mock.method(console, "warn", () => {});

	let refused = `hello@a.${NAME}`;
	let once = false;
	cloudflare.before = (request) => {
		if (request.method !== "POST" || !request.path.endsWith("/email/routing/rules")) return;
		if (!JSON.stringify(request.body).includes(`"${refused}"`)) return;
		if (once) refused = "";
		return refuse(500, 1, "Broken");
	};
	const first = await call(kite.add, "owner", { ...ADD, hostname: `a.${NAME}` });
	assert.equal(first.status, 200, first.text);
	assert.deepEqual(first.body.unroutedAddresses, [`hello@a.${NAME}`]);
	assert.deepEqual(hostnames().sort(), [`a.${NAME}`, NAME]);

	// One that works the second time is no news, and neither is one on another domain: that has its catch-all.
	refused = `sales@b.${NAME}`;
	once = true;
	const second = await call(kite.add, "owner", { ...ADD, hostname: `b.${NAME}` });
	assert.deepEqual(second.body.unroutedAddresses, []);
	refused = `hello@${NAME}`;
	once = false;
	cloudflare.rules = [];
	const third = await call(kite.add, "owner", { ...ADD, hostname: `c.${NAME}` });
	assert.deepEqual(third.body.unroutedAddresses, []);
});

test("the API refuses by default; the exact action or the documented replaceMxRecords is the consent", async (t) => {
	const { cloudflare, env } = await setup(t, routingRule(FORWARD));
	const ask = (extra) =>
		kite.addDomainAsRequested(env, "owner", { ...ADD, ...extra }).then(
			() => null,
			(error) => kite.getDomainProvisioningError(error, "Failed"),
		);
	for (const extra of [{}, { replaceMxRecords: true, confirmedCatchAll: WORKER }]) {
		const failure = await ask(extra);
		assert.equal(failure.status, 409);
		assert.equal(failure.code, "CATCH_ALL_CONFLICT");
		assert.match(failure.message, /Forward to Orders@old\.example\.net/);
	}
	assert.deepEqual(changes(cloudflare), []);
	assert.equal(await ask({ replaceMxRecords: true }), null);
	assert.deepEqual(actionsNow(cloudflare), KITE);
});

test("Node has no Email Worker, so its add neither asks about the catch-all nor changes it", async (t) => {
	const old = routingRule(FORWARD);
	const { cloudflare, env } = await setup(t, old);
	await kite.addDomainAsRequested({ ...env, KITE_RUNTIME: "node" }, "owner", ADD);
	assert.deepEqual(cloudflare.catchAll["zone-1"], old);
});

test("what an action does is said in words, with names as Cloudflare gives them", () => {
	assert.equal(kite.routingActionText([]), "Nothing");
	assert.equal(kite.routingActionText([{ type: "drop", value: [] }]), "Drop the mail");
	assert.equal(
		kite.routingActionText([...FORWARD, ...WORKER]),
		"Forward to Orders@old.example.net; Send to the Worker ticket-worker",
	);
	assert.equal(kite.routingActionText([{ type: "new_kind", value: ["x"] }]), "new_kind x");
});
