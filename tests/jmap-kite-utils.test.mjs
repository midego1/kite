import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

// The pure rules of urn:kite:app's mail properties and filter (src/lib/jmap/kite-utils.ts, B5 of the macOS plan);
// tests/jmap-kite-app.test.mjs runs them through the JMAP processor on a migrated database.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundleDirectory = makeBundleDirectory("kite-jmap-kite-utils-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));
await build({
	entryPoints: [join(root, "src/lib/jmap/kite-utils.ts")],
	outfile: join(bundleDirectory, "entry.mjs"),
	bundle: true,
	sourcemap: "inline",
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
});
const utils = await import(pathToFileURL(join(bundleDirectory, "entry.mjs")).href);

test("the session names every property and filter, and a get answers one only when asked for with the capability", () => {
	assert.deepEqual(utils.kiteMailSurface(), {
		emailProperties: [
			"kite:authWarning",
			"kite:attachmentRisk",
			"kite:snoozedUntil",
			"kite:noteCount",
			"kite:bodyUnavailable",
		],
		mailboxProperties: ["kite:color", "kite:unreadEmails", "kite:totalEmails"],
		emailQueryFilters: ["kite:screening"],
	});
	const known = utils.KITE_EMAIL_PROPERTIES;
	assert.deepEqual([...utils.requestedKiteProperties(known, ["id", "kite:noteCount"], true)], ["kite:noteCount"]);
	assert.deepEqual([...utils.requestedKiteProperties(known, ["kite:noteCount"], false)], [], "without the capability");
	assert.deepEqual([...utils.requestedKiteProperties(known, null, true)], [], "the default list has none");
	assert.deepEqual(
		[...utils.requestedKiteProperties(utils.KITE_MAILBOX_PROPERTIES, ["kite:color"], true)],
		["kite:color"],
	);
});

test("held mail has a log key of its own per mailbox, read only with the capability", () => {
	assert.deepEqual(utils.logKeysFor(["mbx-1"], true), ["mbx-1", "mbx-1~held"]);
	assert.equal(utils.isHeldKey("mbx-1~held"), true);
	assert.equal(utils.isHeldKey("mbx-1"), false);
	assert.deepEqual(utils.logKeysFor(["a", "b"], false), ["a", "b"]);
	assert.deepEqual(utils.logKeysFor(["a", "b"], true), ["a", "b", "a~held", "b~held"]);
	assert.deepEqual(utils.keysOfMailboxes(["a", "b", "a~held", "b~held"], new Set(["b"])), ["b", "b~held"]);
});

test("kite:screening is found anywhere in a filter, and any kite: key is named for a request without the capability", () => {
	assert.equal(utils.mentionsScreening(null), false);
	assert.equal(utils.mentionsScreening({ "kite:screening": true }), true);
	assert.equal(utils.mentionsScreening({ "kite:screening": false }), true, "false asks about held mail too");
	assert.equal(
		utils.mentionsScreening({
			operator: "AND",
			conditions: [{ from: "a" }, { operator: "NOT", conditions: [{ "kite:screening": true }] }],
		}),
		true,
	);
	assert.equal(utils.mentionsScreening({ operator: "OR", conditions: [{ from: "a" }] }), false);
	assert.equal(utils.mentionsScreening({ operator: "OR" }), false, "an operator without conditions");
	assert.equal(utils.kiteFilterKey(undefined), null);
	assert.equal(utils.kiteFilterKey({ from: "a", subject: "b" }), null);
	assert.equal(utils.kiteFilterKey({ operator: "AND", conditions: [{ "kite:other": 1 }] }), "kite:other");
});

test("kite:authWarning is the reader's sender warning for received mail, the matched address for full access only", () => {
	const signals = (...ids) => JSON.stringify(ids.map((id) => ({ id, score: 1, reason: id })));
	const inbound = (spamSignals) => ({ direction: "inbound", spamSignals });
	assert.equal(utils.authWarningFor(inbound(null), null, true), null, "nothing stored, nothing matched");
	assert.deepEqual(utils.authWarningFor(inbound(signals("dmarc_failed", "spf_failed")), null, true), {
		concerns: ["dmarc_failed", "spf_failed"],
		spoofedContact: null,
	});
	assert.equal(utils.authWarningFor(inbound(signals("dmarc_passed", "spf_failed")), null, true), null);
	assert.deepEqual(utils.authWarningFor(inbound(null), "boss@corp.test", true), {
		concerns: ["display_name_spoof"],
		spoofedContact: "boss@corp.test",
	});
	assert.deepEqual(utils.authWarningFor(inbound(null), "boss@corp.test", false), {
		concerns: ["display_name_spoof"],
		spoofedContact: true,
	});
	assert.equal(utils.authWarningFor({ direction: "outbound", spamSignals: signals("dmarc_failed") }, null, true), null);
});

test("kite:attachmentRisk lists the attachments the web warns about first, with the most serious level", () => {
	const attachment = (id, filename, contentType = "application/octet-stream") => ({ id, filename, contentType });
	assert.equal(utils.attachmentRiskFor([]), null);
	assert.equal(utils.attachmentRiskFor([attachment("a1", "report.pdf", "application/pdf")]), null);
	const risk = utils.attachmentRiskFor([
		attachment("a1", "report.pdf", "application/pdf"),
		attachment("a2", "invoice.pdf.exe"),
		attachment("a3", "photos.zip", "application/zip"),
	]);
	assert.equal(risk.level, "danger");
	assert.deepEqual(
		risk.attachments.map((item) => [item.blobId, item.level, item.archive]),
		[
			["att~a2", "danger", false],
			["att~a3", "warning", true],
		],
	);
	assert.ok(risk.attachments[0].reasons.length > 0);
	// An archive by its declared type alone still needs the server to look inside first.
	const hidden = utils.attachmentRiskFor([attachment("a4", "scan.pdf", "application/zip")]);
	assert.deepEqual(
		hidden.attachments.map((item) => item.archive),
		[true],
	);
});

test("kite:snoozedUntil: a future UTCDate for received mail, null to wake any received mail, nothing else", () => {
	const now = new Date("2026-12-16T10:00:00Z");
	const inbox = { direction: "inbound", status: "received" };
	assert.deepEqual(utils.snoozePatch({ keywords: {} }, inbox, now), { set: false });
	assert.deepEqual(utils.snoozePatch({ "kite:snoozedUntil": "2026-12-17T08:00:00Z" }, inbox, now), {
		set: true,
		value: new Date("2026-12-17T08:00:00Z"),
	});
	assert.deepEqual(utils.snoozePatch({ "kite:snoozedUntil": "2026-12-17T08:00:00.250Z" }, inbox, now).set, true);
	assert.deepEqual(utils.snoozePatch({ "kite:snoozedUntil": null }, { ...inbox, status: "archived" }, now), {
		set: true,
		value: null,
	});
	// Mail in one of the mailbox's folders is received too, and the web snoozes it.
	assert.equal(utils.snoozePatch({ "kite:snoozedUntil": "2026-12-17T08:00:00Z" }, inbox, now).set, true);
	// Days and times `Date` would roll over (February 30, 24:00, 08:60) are refused, not moved.
	for (const value of [
		"2026-12-17T08:00:00+01:00",
		"tomorrow",
		1_800_000_000,
		"2026-13-45T99:00:00Z",
		"2027-02-30T08:00:00Z",
		"2027-04-31T08:00:00Z",
		"2027-01-01T24:00:00Z",
		"2027-01-01T08:60:00Z",
	])
		assert.deepEqual(
			utils.snoozePatch({ "kite:snoozedUntil": value }, inbox, now),
			{ error: "kite:snoozedUntil must be a UTCDate or null" },
			String(value),
		);
	assert.deepEqual(utils.snoozePatch({ "kite:snoozedUntil": "2026-12-16T09:00:00Z" }, inbox, now), {
		error: "Choose a future snooze time",
	});
	assert.deepEqual(
		utils.snoozePatch({ "kite:snoozedUntil": "2026-12-17T08:00:00Z" }, { ...inbox, status: "archived" }, now),
		{ error: "Only mail in the Inbox or one of its folders can be snoozed" },
	);
	assert.deepEqual(utils.snoozePatch({ "kite:snoozedUntil": null }, { direction: "outbound", status: "sent" }, now), {
		error: "Only received mail can be snoozed",
	});
});
