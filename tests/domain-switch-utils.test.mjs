import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

const off = await bundleModules("kite-domain-switch-utils-", [
	[
		"DomainSwitchedOffError, isSwitchedOffMessage, hostnameOf, splitBySwitch, wasTakenInBefore, takenInAt",
		"src/lib/domains/switched-off-utils.ts",
	],
	["SenderRefusedError", "src/lib/email/sender-errors.ts"],
]);
const page = await bundleModules("kite-domain-switch-page-", [
	["switchOffQuestion, unroutedText", "src/app/(admin)/domains/domain-switch-utils.ts"],
]);

test("the refusal names the domain and what to do, and is known by its text", () => {
	const error = new off.DomainSwitchedOffError("example.com");
	assert.ok(error instanceof off.SenderRefusedError);
	assert.match(error.message, /^example\.com is switched off\. An administrator can switch it on again/);
	assert.equal(off.isSwitchedOffMessage(error.message), true);
	assert.equal(off.isSwitchedOffMessage("Send failed"), false);
});

test("only the domain itself counts, never a subdomain or a longer name", () => {
	assert.equal(off.hostnameOf("Sam <Sam@Example.COM>"), "example.com");
	const addresses = ["a@example.com", "a@mail.example.com", "a@notexample.com", "B@EXAMPLE.com"];
	assert.deepEqual(off.splitBySwitch(addresses, new Set(["example.com"])), {
		on: ["a@mail.example.com", "a@notexample.com"],
		off: ["a@example.com", "B@EXAMPLE.com"],
	});
	assert.deepEqual(off.splitBySwitch(addresses, new Set()), { on: addresses, off: [] });
});

test("the time a message came in is the earliest thing that says so", () => {
	const rawR2Key = "inbound/1800000000000-abc.eml";
	assert.equal(off.takenInAt({ rawR2Key }), 1_800_000_000_000);
	assert.equal(off.takenInAt({ rawR2Key, heldSince: 1_700_000_000_000 }), 1_700_000_000_000);
	assert.equal(off.takenInAt({ rawR2Key, waitingSince: 1_800_000_000_500 }), 1_800_000_000_000);
	assert.equal(off.takenInAt({ rawR2Key: "inbound/ses-abc.eml", heldSince: 5 }), 5);
	assert.equal(off.takenInAt({ rawR2Key: "inbound/ses-abc.eml" }), 0);
});

test("mail counts as taken in before the switch up to a minute after it, and at the door never", () => {
	const disabledAt = new Date(1_000_000);
	assert.equal(off.wasTakenInBefore(disabledAt, undefined), false);
	assert.equal(off.wasTakenInBefore(disabledAt, 0), true);
	assert.equal(off.wasTakenInBefore(disabledAt, 1_059_999), true);
	assert.equal(off.wasTakenInBefore(disabledAt, 1_060_000), false);
});

const impact = {
	sendsSystemMail: false,
	onlySystemSender: false,
	waitingMessages: 0,
	recoveryAddresses: 0,
	receivingProvider: "cloudflare",
};

test("the question says what stops and what stays, and warns only about what is true", () => {
	const plain = page.switchOffQuestion("example.com", impact);
	assert.equal(plain.title, "Switch example.com off?");
	assert.match(plain.description, /The sender is told that it was not delivered/);
	assert.match(plain.description, /stay as they are/);
	assert.doesNotMatch(plain.description, /password|recovery|fail/);

	const only = page.switchOffQuestion("example.com", { ...impact, sendsSystemMail: true, onlySystemSender: true });
	assert.match(only.description, /the only domain that sends Kite's own mail/);
	assert.match(only.description, /needs an administrator to set a new one/);

	const other = page.switchOffQuestion("example.com", { ...impact, sendsSystemMail: true });
	assert.match(other.description, /Another domain takes over/);
	assert.doesNotMatch(other.description, /only domain/);
});

test("the question counts people and waiting mail, and says when a sender is not told", () => {
	const one = page.switchOffQuestion("example.com", {
		...impact,
		receivingProvider: "ses",
		waitingMessages: 1,
		recoveryAddresses: 1,
	}).description;
	assert.match(one, /The sender is not told/);
	assert.match(one, /1 person has a recovery address/);
	assert.match(one, /1 scheduled or waiting message from it fails/);
	const more = page.switchOffQuestion("example.com", {
		...impact,
		waitingMessages: 3,
		recoveryAddresses: 2,
	}).description;
	assert.match(more, /2 people have a recovery address/);
	assert.match(more, /3 scheduled or waiting messages from it fail/);
	assert.match(
		page.switchOffQuestion("example.com", { ...impact, receivingProvider: "resend" }).description,
		/The sender is not told/,
	);
});

test("addresses without a rule are listed, a long list cut short", () => {
	assert.match(page.unroutedText("example.com", ["a@example.com"]), /may get none yet: a@example\.com\./);
	const many = Array.from({ length: 7 }, (_, index) => `a${index}@example.com`);
	assert.match(page.unroutedText("example.com", many), /a4@example\.com and 2 more\./);
});
