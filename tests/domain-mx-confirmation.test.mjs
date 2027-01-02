import assert from "node:assert/strict";
import test from "node:test";
import { domainInstall, loadDomainRoutes } from "./support/domain-routes.mjs";
import { changes, fakeCloudflareZones, mxOf, refuse } from "./support/fake-cloudflare-zones.mjs";

/**
 * Adding a domain that receives mail elsewhere: the server names the MX records, and deletes them only once exactly
 * those were confirmed. Against a fake Cloudflare API.
 */
const kite = await loadDomainRoutes();

const NAME = "shop.example";
const OLD_MX = [
	{ name: NAME, content: "ASPMX.L.mail.example.net", priority: 1 },
	{ name: NAME, content: "alt1.aspmx.l.mail.example.net", priority: 5, comment: "backup", ttl: 300 },
];
const SHOWN = OLD_MX.map(({ content, priority }) => ({ content, priority }));
const OLD_LINES = ["1 ASPMX.L.mail.example.net", "5 alt1.aspmx.l.mail.example.net"];
const ADD = { hostname: NAME, enableRouting: true, sendingProvider: "cloudflare", receivingProvider: "cloudflare" };

async function setup(t, options = {}) {
	const cloudflare = fakeCloudflareZones(t, {
		zones: [{ id: "zone-1", name: NAME, status: "active" }],
		mx: OLD_MX,
		...options,
	});
	return { cloudflare, ...(await domainInstall(t, kite)) };
}

test("mayReplaceMx takes a list only for exactly the records that are there", () => {
	const now = OLD_MX;
	assert.equal(kite.mayReplaceMx(now, SHOWN), true);
	assert.equal(kite.mayReplaceMx(now, [...SHOWN].reverse()), true, "the order says nothing");
	assert.equal(kite.mayReplaceMx(now, SHOWN.slice(1)), false);
	assert.equal(kite.mayReplaceMx(now, [...SHOWN, SHOWN[0]]), false);
	assert.equal(kite.mayReplaceMx(now, [SHOWN[0], SHOWN[0]]), false);
	assert.equal(kite.mayReplaceMx(now, [{ ...SHOWN[0], priority: 2 }, SHOWN[1]]), false);
	assert.equal(kite.mayReplaceMx(now, []), false);
	assert.equal(kite.mayReplaceMx(now, undefined), false);
	assert.equal(kite.mayReplaceMx(now, true), true);
});

test("the add is refused with the records as Cloudflare gives them, and nothing is changed", async (t) => {
	const { cloudflare, call, hostnames } = await setup(t);
	// The flag alone proves nothing about what the person saw, so the app's own route does not take it.
	for (const extra of [{}, { replaceMxRecords: true }, { confirmedMxRecords: [] }]) {
		const { status, body } = await call(kite.add, "owner", { ...ADD, ...extra });
		assert.equal(status, 409);
		assert.equal(body.code, "MX_CONFLICT");
		assert.deepEqual(body.records, SHOWN);
	}
	assert.deepEqual(changes(cloudflare), []);
	assert.deepEqual(mxOf(cloudflare, NAME), OLD_LINES);
	assert.deepEqual(hostnames(), []);
});

test("confirming exactly those records replaces them and adds the domain", async (t) => {
	const { cloudflare, call, hostnames } = await setup(t);
	const { status, text } = await call(kite.add, "owner", { ...ADD, confirmedMxRecords: SHOWN });
	assert.equal(status, 200, text);
	assert.deepEqual(mxOf(cloudflare, NAME), ["10 route1.mx.cloudflare.net"]);
	assert.deepEqual(hostnames(), [NAME]);
});

test("records that changed since they were shown are asked about again", async (t) => {
	const { cloudflare, call, hostnames } = await setup(t);
	cloudflare.mx.push({ id: "mx-new", type: "MX", name: NAME, content: "in.other.example.org", priority: 20 });
	const { status, body } = await call(kite.add, "owner", { ...ADD, confirmedMxRecords: SHOWN });
	assert.equal(status, 409);
	assert.equal(body.code, "MX_CONFLICT");
	assert.deepEqual(body.records, [...SHOWN, { content: "in.other.example.org", priority: 20 }]);
	assert.deepEqual(changes(cloudflare), []);
	assert.deepEqual(hostnames(), []);

	const again = await call(kite.add, "owner", { ...ADD, confirmedMxRecords: body.records });
	assert.equal(again.status, 200);
});

test("a record that appears while the add runs is not deleted: the rest is put back and it is asked again", async (t) => {
	const { cloudflare, call, hostnames } = await setup(t);
	cloudflare.before = (request, state) => {
		if (request.method !== "DELETE" || state.mx.some((record) => record.id === "mx-late")) return;
		state.mx.push({ id: "mx-late", type: "MX", name: NAME, content: "late.example.org", priority: 30 });
	};
	const { status, body } = await call(kite.add, "owner", { ...ADD, confirmedMxRecords: SHOWN });
	assert.equal(status, 409);
	assert.equal(body.code, "MX_CONFLICT");
	assert.deepEqual(body.records, [{ content: "late.example.org", priority: 30 }]);
	assert.deepEqual(mxOf(cloudflare, NAME), [...OLD_LINES, "30 late.example.org"].sort());
	assert.equal(cloudflare.mx.find((record) => record.priority === 5).comment, "backup");
	assert.deepEqual(hostnames(), []);
});

test("a setup that fails after the records were deleted puts them back", async (t) => {
	const { cloudflare, call, hostnames } = await setup(t);
	cloudflare.before = (request) =>
		request.path.endsWith("/email/sending/subdomains") ? refuse(500, 1, "Broken") : undefined;
	const { status } = await call(kite.add, "owner", { ...ADD, confirmedMxRecords: SHOWN });
	assert.equal(status, 400);
	assert.deepEqual(mxOf(cloudflare, NAME), OLD_LINES);
	const backup = cloudflare.mx.find((record) => record.priority === 5);
	assert.deepEqual([backup.ttl, backup.comment], [300, "backup"]);
	assert.equal(cloudflare.routing.size, 0);
	assert.deepEqual(hostnames(), []);
});

test("records that cannot be put back are named, and the others still are put back", async (t) => {
	const { cloudflare, call } = await setup(t);
	cloudflare.before = (request) => {
		if (request.path.endsWith("/email/sending/subdomains")) return refuse(500, 1, "Broken");
		if (request.method === "POST" && request.body?.priority === 1) return refuse(500, 1, "Broken");
	};
	const logged = t.mock.method(console, "error", () => {});
	const { body } = await call(kite.add, "owner", { ...ADD, confirmedMxRecords: SHOWN });
	assert.match(body.error, /could not be put back.*: 1 ASPMX\.L\.mail\.example\.net$/);
	assert.deepEqual(mxOf(cloudflare, NAME), [OLD_LINES[1]]);
	// The answer may never be read, so the log keeps the record too, and nothing about the person.
	const lines = logged.mock.calls.map((entry) => entry.arguments.join(" ")).join("\n");
	assert.match(lines, /are gone: 1 ASPMX\.L\.mail\.example\.net/);
	assert.doesNotMatch(lines, /owner/);
});

test("records that cannot be read stop the add before anything is changed", async (t) => {
	const { cloudflare, call, hostnames } = await setup(t);
	cloudflare.before = (request) => (request.path.endsWith("/dns_records") ? refuse(403, 10000, "No") : undefined);
	const { status } = await call(kite.add, "owner", { ...ADD, confirmedMxRecords: SHOWN });
	assert.equal(status, 400);
	assert.deepEqual(changes(cloudflare), []);
	assert.deepEqual(hostnames(), []);
});

test("a subdomain is held to its own MX records, not to those of the domain above it", async (t) => {
	const { cloudflare, call, hostnames } = await setup(t);
	const { status, text } = await call(kite.add, "owner", { ...ADD, hostname: `kite.${NAME}` });
	assert.equal(status, 200, text);
	assert.deepEqual(mxOf(cloudflare, NAME), OLD_LINES);
	assert.deepEqual(hostnames(), [`kite.${NAME}`]);
});

test("a domain that already uses Cloudflare Email Routing is added without a question", async (t) => {
	const { call } = await setup(t, { mx: [{ name: NAME, content: "route1.mx.cloudflare.net.", priority: 10 }] });
	assert.equal((await call(kite.add, "owner", ADD)).status, 200);
});

test("another receiving service leaves the MX records alone", async (t) => {
	const { cloudflare, call, hostnames } = await setup(t);
	const added = await call(kite.add, "owner", { ...ADD, receivingProvider: "resend", sendingProvider: "none" });
	assert.equal(added.status, 200);
	assert.deepEqual(changes(cloudflare), []);
	assert.deepEqual(hostnames(), [NAME]);
});

test("Cloudflare sending that the MX records stand in the way of is refused without offering to delete them", async (t) => {
	const { cloudflare, call, hostnames } = await setup(t);
	const { status, body } = await call(kite.add, "owner", {
		...ADD,
		receivingProvider: "none",
		confirmedMxRecords: SHOWN,
	});
	assert.equal(status, 409);
	assert.notEqual(body.code, "MX_CONFLICT", "the page would ask, and ask again");
	assert.match(body.error, /1 ASPMX\.L\.mail\.example\.net/);
	assert.deepEqual(mxOf(cloudflare, NAME), OLD_LINES);
	assert.deepEqual(hostnames(), []);
});

test("the API's documented replaceMxRecords still replaces, and a list sent beside it is what counts", async (t) => {
	const { cloudflare, env } = await setup(t);
	const wrong = { ...ADD, replaceMxRecords: true, confirmedMxRecords: [SHOWN[0]] };
	const error = await kite.addDomainAsRequested(env, "owner", wrong).catch((reason) => reason);
	const failure = kite.getDomainProvisioningError(error, "Failed");
	assert.equal(failure.status, 409);
	assert.equal(failure.code, "MX_RECORDS_CONFLICT");
	assert.deepEqual(failure.records, SHOWN);
	assert.deepEqual(changes(cloudflare), []);

	await kite.addDomainAsRequested(env, "owner", { ...ADD, replaceMxRecords: true });
	assert.deepEqual(mxOf(cloudflare, NAME), ["10 route1.mx.cloudflare.net"]);
});

test("with Email Routing already on, a failed setup removes only the MX records it added", async (t) => {
	for (const hostname of [NAME, `mail.${NAME}`]) {
		const own = { name: hostname, content: "route3.mx.cloudflare.net", priority: 30 };
		const { cloudflare, call } = await setup(t, {
			mx: [...OLD_MX.map((record) => ({ ...record, name: hostname })), own],
			routing: ["zone-1"],
		});
		cloudflare.before = (request) =>
			request.path.endsWith("/email/sending/subdomains") ? refuse(500, 1, "Broken") : undefined;
		const { status } = await call(kite.add, "owner", { ...ADD, hostname, confirmedMxRecords: SHOWN });
		assert.equal(status, 400);
		assert.deepEqual(mxOf(cloudflare, hostname), [...OLD_LINES, "30 route3.mx.cloudflare.net"].sort());
		assert.equal(cloudflare.routing.size, 1, "what was on stays on");
	}
});

test("MX records of a subdomain that switching Email Routing off leaves are removed too, or named", async (t) => {
	const hostname = `mail.${NAME}`;
	for (const refused of [false, true]) {
		const { cloudflare, call } = await setup(t, { mx: OLD_MX.map((record) => ({ ...record, name: hostname })) });
		t.mock.method(console, "error", () => {});
		cloudflare.before = (request, state) => {
			if (request.path.endsWith("/email/sending/subdomains")) return refuse(500, 1, "Broken");
			const record = state.mx.find((item) => request.path.endsWith(`/dns_records/${item.id}`));
			if (refused && record?.content.endsWith(".mx.cloudflare.net")) return refuse(400, 1046, "Locked");
		};
		const { body } = await call(kite.add, "owner", { ...ADD, hostname, confirmedMxRecords: SHOWN });
		assert.deepEqual(
			mxOf(cloudflare, hostname),
			[...OLD_LINES, ...(refused ? ["10 route1.mx.cloudflare.net"] : [])].sort(),
		);
		if (refused) assert.match(body.error, /could not be removed.*: 10 route1\.mx\.cloudflare\.net/);
		else assert.doesNotMatch(body.error, /could not/);
	}
});

test("a delete or an enable whose answer is lost is undone as well", async (t) => {
	for (const lost of ["DELETE /dns_records/mx-1", "POST /email/routing/dns"]) {
		const { cloudflare, call } = await setup(t);
		cloudflare.before = (request, state) => {
			if (!`${request.method} ${request.path.replace("/zones/zone-1", "")}`.startsWith(lost)) return;
			if (request.method === "DELETE") state.mx = state.mx.filter((record) => record.id !== "mx-1");
			else {
				state.routing.add("zone-1");
				state.mx.push({ id: "mx-cf", type: "MX", name: NAME, content: "route1.mx.cloudflare.net", priority: 10 });
			}
			throw new TypeError("fetch failed");
		};
		const { status, body } = await call(kite.add, "owner", { ...ADD, confirmedMxRecords: SHOWN });
		assert.equal(status, 400);
		assert.doesNotMatch(body.error, /could not be put back/);
		assert.deepEqual(mxOf(cloudflare, NAME), OLD_LINES, lost);
		assert.equal(cloudflare.routing.size, 0);
	}
});

test("without Email Routing the confirmed records stay: nothing would receive the mail", async (t) => {
	const { cloudflare, call } = await setup(t);
	const body = { ...ADD, enableRouting: false, confirmedMxRecords: SHOWN };
	assert.equal((await call(kite.add, "owner", body)).status, 409, "Cloudflare sending refuses beside them");
	assert.equal((await call(kite.add, "owner", { ...body, sendingProvider: "none" })).status, 200);
	assert.deepEqual(mxOf(cloudflare, NAME), OLD_LINES);
});

test("the first setup shows the records it will ask about", async (t) => {
	const { env } = await setup(t);
	env.DB.db.exec("DELETE FROM users");
	const response = await kite.setupMx(
		new Request("https://kite.test/api/setup/domain/mx", { method: "POST", body: JSON.stringify({ hostname: NAME }) }),
	);
	assert.deepEqual(await response.json(), { records: SHOWN });
});

test("when the MX records cannot be looked at afterwards, the answer says so and the old ones are still put back", async (t) => {
	const { cloudflare, call } = await setup(t);
	let broken = false;
	cloudflare.before = (request) => {
		if (request.path.endsWith("/email/sending/subdomains")) broken = true;
		if (request.path.endsWith("/email/sending/subdomains")) return refuse(500, 1, "Broken");
		if (broken && request.method === "GET" && request.path.endsWith("/dns_records")) return refuse(500, 1, "Broken");
	};
	const { body } = await call(kite.add, "owner", { ...ADD, confirmedMxRecords: SHOWN });
	assert.match(body.error, /MX records of shop\.example could not be checked afterwards/);
	assert.deepEqual(mxOf(cloudflare, NAME), OLD_LINES);
});
