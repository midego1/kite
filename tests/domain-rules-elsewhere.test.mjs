import assert from "node:assert/strict";
import test from "node:test";
import { domainInstall, loadDomainRoutes } from "./support/domain-routes.mjs";
import { changes, fakeCloudflareZones, refuse, routingRule } from "./support/fake-cloudflare-zones.mjs";

/**
 * A rule in Cloudflare Email Routing that sends one address's mail elsewhere stays when its domain is added: Kite makes
 * no second rule for that address and names it, before the add where it can and in the answer. Against a fake Cloudflare.
 */
const kite = await loadDomainRoutes();

const NAME = "shop.example";
const ADD = { hostname: NAME, enableRouting: true, sendingProvider: "cloudflare", receivingProvider: "cloudflare" };
const FORWARD = [{ type: "forward", value: ["team@old.example.net"] }];
const KITE = [{ type: "worker", value: ["kite"] }];
const EARLIER = [{ type: "worker", value: ["mailflare"] }];

/** The owner has an all-domains mailbox `info` on a domain that is in Kite already. */
async function setup(t, { rules = [], routing = ["zone-1"], catchAll } = {}) {
	const cloudflare = fakeCloudflareZones(t, {
		zones: [
			{ id: "zone-1", name: NAME, status: "active" },
			{ id: "zone-2", name: "first.example", status: "active" },
		],
		routing,
		rules: rules.map((rule, index) => ({ id: `old-${index}`, ...rule })),
		catchAll: catchAll ? { "zone-1": catchAll } : {},
	});
	const install = await domainInstall(t, kite, { domains: [{ hostname: "first.example", zoneId: "zone-2" }] });
	install.env.DB.db.exec(`UPDATE domains SET receiving_provider = 'cloudflare', status = 'active';
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, use_all_domains, created_at)
		VALUES ('mbx', 'owner', 'dom-0', 'info', 1, 1)`);
	/** What is done with an address's mail, one entry per enabled rule. */
	const rulesFor = (address) =>
		cloudflare.rules
			.filter((rule) => rule.enabled && rule.matchers[0].value === address)
			.map((rule) => rule.actions[0].value[0]);
	return { cloudflare, rulesFor, ...install };
}

test("an add makes no second rule for an address whose mail goes elsewhere, and names it", async (t) => {
	for (const hostname of [NAME, `kite.${NAME}`])
		for (const options of [{}, { routing: [] }, { catchAll: routingRule(FORWARD) }]) {
			const address = `info@${hostname}`;
			const rules = [
				routingRule(FORWARD, { address: `a@${hostname}` }),
				routingRule(FORWARD, { address }),
				routingRule(FORWARD, { address: `off@${hostname}`, enabled: false }),
				routingRule(KITE, { address: `sales@${hostname}` }),
			];
			const { rulesFor, call } = await setup(t, { rules, ...options });
			const { status, body, text } = await call(kite.add, "owner", { ...ADD, hostname, confirmedCatchAll: FORWARD });
			assert.equal(status, 200, text);
			assert.deepEqual(rulesFor(address), FORWARD[0].value);
			// The address of a mailbox comes first; one that is off or goes to Kite is no news.
			assert.deepEqual(body.rulesElsewhere, {
				rules: [
					{ address, actions: FORWARD },
					{ address: `a@${hostname}`, actions: FORWARD },
				],
				moreRules: 0,
			});
			assert.deepEqual(body.unroutedAddresses, []);
			assert.match(kite.addedDomainNotes(body).join(), new RegExp(`${address}: Forward to team@old.example.net`));
		}
});

test("without such a rule the mailbox gets its own, and nothing is said", async (t) => {
	const { rulesFor, call } = await setup(t, {
		rules: [routingRule(FORWARD, { address: `info@${NAME}`, enabled: false })],
	});
	const { body } = await call(kite.add, "owner", ADD);
	assert.deepEqual(rulesFor(`info@${NAME}`), ["kite"]);
	assert.deepEqual(body.rulesElsewhere, { rules: [], moreRules: 0 });
	assert.deepEqual(kite.addedDomainNotes(body), []);
	// A domain that receives another way has no such rules to speak of.
	const other = await call(kite.add, "owner", { ...ADD, hostname: `b.${NAME}`, receivingProvider: "none" });
	assert.equal("rulesElsewhere" in other.body, false);
});

test("a rule to a Worker of an earlier name stays on a new domain, and is repaired on one Kite had", async (t) => {
	const rules = [NAME, "first.example"].map((host) => routingRule(EARLIER, { address: `info@${host}` }));
	const { rulesFor, call } = await setup(t, { rules });
	const { body } = await call(kite.add, "owner", ADD);
	assert.deepEqual(rulesFor(`info@${NAME}`), ["mailflare"]);
	assert.deepEqual(rulesFor("info@first.example"), ["kite"]);
	assert.equal(body.rulesElsewhere.rules.length, 1);
});

test("rules that cannot be read after the add are said to be unknown", async (t) => {
	const { cloudflare, call } = await setup(t);
	t.mock.method(console, "warn", () => {});
	cloudflare.before = ({ path }) => (path === "/zones/zone-1/email/routing/rules" ? refuse(500, 1, "No") : undefined);
	const { status, body } = await call(kite.add, "owner", ADD);
	assert.equal(status, 200);
	assert.equal(body.rulesElsewhere, null);
	assert.match(kite.addedDomainNotes(body).join(), /could not read its rules/);
});

test("old rules that wake with Email Routing are named by the check before the add", async (t) => {
	const rules = [routingRule(FORWARD, { address: `info@${NAME}` })];
	const { cloudflare, env, call } = await setup(t, { rules, routing: [] });
	const ask = async () => (await call(kite.check, "owner", { hostname: NAME })).body.domain.wakingRules;
	assert.deepEqual(await ask(), { rules: [{ address: `info@${NAME}`, actions: FORWARD }], moreRules: 0 });
	assert.deepEqual(changes(cloudflare), []);
	assert.equal((await call(kite.check, "plain", { hostname: NAME })).status, 403);

	// Nor to somebody who could not add it, because a name on it is another account's.
	const claim = env.DB.db.prepare(
		"INSERT INTO domains (id, user_id, hostname, zone_id, created_at) VALUES ('theirs', 'other', ?, ?, 1)",
	);
	for (const [hostname, zoneId] of [
		[`mail.${NAME}`, "zone-1"],
		[NAME, "manual"],
	]) {
		claim.run(hostname, zoneId);
		assert.equal(await ask(), undefined);
		env.DB.db.exec("DELETE FROM domains WHERE id = 'theirs'");
	}

	// Not when it is on already, and a check that cannot tell still finds the domain.
	cloudflare.routing.add("zone-1");
	assert.equal(await ask(), undefined);
	cloudflare.routing.clear();
	cloudflare.before = ({ path }) => (path.includes("/email/routing") ? refuse(403, 10000, "No") : undefined);
	t.mock.method(console, "warn", () => {});
	assert.equal(await ask(), undefined);
});

test("setting receiving up again and saving the mailbox leave the address to its rule until that is gone", async (t) => {
	const address = `info@${NAME}`;
	const { cloudflare, env, rulesFor, call } = await setup(t, { rules: [routingRule(FORWARD, { address })] });
	const { body } = await call(kite.add, "owner", ADD);
	env.DB.db.exec(`INSERT INTO mailbox_aliases (id, mailbox_id, domain_id, local_part, created_at)
		SELECT 'alias', 'mbx', id, 'help', 1 FROM domains WHERE hostname = '${NAME}'`);
	cloudflare.rules.push({ id: "old-9", ...routingRule(FORWARD, { address: `help@${NAME}` }) });

	const again = () => call(kite.setupReceivingAgain, "owner", {}, { id: body.domain.id, provider: "cloudflare" });
	const save = () => call(kite.saveMailbox, "owner", { useAllDomains: true }, { id: "mbx" });
	for (const answer of [await again(), await save()]) {
		assert.equal(answer.status, 200, answer.text);
		assert.deepEqual([...answer.body.keptAddresses].sort(), [`help@${NAME}`, address]);
		assert.match(kite.keptRulesNote(answer.body.keptAddresses), /remove the rule in Cloudflare/);
		assert.deepEqual(rulesFor(address), FORWARD[0].value);
		assert.deepEqual(rulesFor(`help@${NAME}`), FORWARD[0].value);
	}
	// The alias alone, of a mailbox that is not on this domain.
	env.DB.db.exec("UPDATE mailboxes SET use_all_domains = 0");
	assert.deepEqual((await again()).body.keptAddresses, [`help@${NAME}`]);
	assert.deepEqual(rulesFor(`help@${NAME}`), FORWARD[0].value);
	// Turning all domains on for the first time keeps to it too.
	assert.equal((await save()).body.keptAddresses.length, 2);

	cloudflare.rules = [];
	const saved = await save();
	assert.equal(saved.body.keptAddresses, undefined);
	assert.deepEqual(rulesFor(address), ["kite"]);
});

test("the first setup leaves the owner's address to its rule, also when it is undone", async (t) => {
	const address = `me@${NAME}`;
	const { cloudflare, env, rulesFor, call } = await setup(t, { rules: [routingRule(EARLIER, { address })] });
	env.DB.db.exec("DELETE FROM users");
	t.mock.method(console, "warn", () => {});
	const body = { username: "me", domain: NAME, password: "correct horse battery", resetEmail: "me@outside.example" };
	const broken = env.DB.db.exec.bind(env.DB.db);
	broken("CREATE TRIGGER no_mailbox BEFORE INSERT ON mailboxes BEGIN SELECT RAISE(ABORT, 'broken'); END");
	const failed = await call(kite.register, null, body);
	assert.notEqual(failed.status, 200);
	assert.deepEqual(rulesFor(address), ["mailflare"]);

	broken("DROP TRIGGER no_mailbox");
	const done = await call(kite.register, null, body);
	assert.equal(done.status, 200, done.text);
	assert.deepEqual(rulesFor(address), ["mailflare"]);
	assert.deepEqual(done.body.rulesElsewhere.rules, [{ address, actions: EARLIER }]);
	assert.ok(cloudflare.calls.length > 0);
});

test("an undo that can neither put the catch-all back nor turn routing off names both", async (t) => {
	const { cloudflare, call } = await setup(t, { routing: [], catchAll: routingRule(FORWARD) });
	t.mock.method(console, "warn", () => {});
	t.mock.method(console, "error", () => {});
	let puts = 0;
	cloudflare.before = ({ method, path }) => {
		if (path.endsWith("/email/sending/subdomains")) return refuse(500, 1, "Broken");
		if (path.endsWith("/catch_all") && method === "PUT" && ++puts === 2) return refuse(500, 1, "Broken");
		if (path.endsWith("/routing/dns") && method === "DELETE") return refuse(500, 1, "Broken");
	};
	const { body } = await call(kite.add, "owner", ADD);
	assert.match(body.error, /catch-all .* could not be put back.*Forward to team@old\.example\.net/);
	assert.match(body.error, /Email Routing was turned on and could not be turned off again/);

	// One that never went on is refused the same way, and is nothing to report.
	cloudflare.routing.clear();
	cloudflare.before = ({ method, path }) =>
		path.endsWith("/routing/dns") && method !== "GET" ? refuse(500, 1, "Broken") : undefined;
	assert.doesNotMatch((await call(kite.add, "owner", ADD)).body.error, /turned off again/);
});
