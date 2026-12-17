import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";

import {
	addItem,
	droppedUrls,
	emptyFeed,
	feedItems,
	parseSigned,
	publicKeyOf,
	stripSignature,
	verifies,
} from "./appcast.mjs";

const signed = 'sparkle:edSignature="c2lnbmF0dXJl+/A=" length="1234567"';
const item = (build, channel = "stable", version = "0.2.0") => ({
	version,
	build,
	channel,
	url: `https://kite-updates.midego.net/macos/Kite-${version}-${build}.zip`,
	notes: "### Fixed\n\n- Something fixed.\n",
	bundleId: "net.midego.kite",
	...parseSigned(signed),
	date: new Date(Date.UTC(2026, 11, 16, 12)),
});

test("an update goes into an empty feed with its signature, length and requirements", () => {
	const feed = addItem("", item(100));
	assert.match(feed, /^<\?xml version="1.0" encoding="utf-8"\?>/);
	assert.match(feed, /xmlns:sparkle="http:\/\/www.andymatuschak.org\/xml-namespaces\/sparkle"/);
	assert.match(feed, /<sparkle:version>100<\/sparkle:version>/);
	assert.match(feed, /<sparkle:shortVersionString>0.2.0<\/sparkle:shortVersionString>/);
	assert.match(feed, /<sparkle:minimumSystemVersion>14.0<\/sparkle:minimumSystemVersion>/);
	assert.match(feed, /<sparkle:hardwareRequirements>arm64<\/sparkle:hardwareRequirements>/);
	assert.match(feed, /length="1234567" type="application\/octet-stream" sparkle:edSignature="c2lnbmF0dXJl\+\/A="/);
	assert.match(feed, /<pubDate>Wed, 16 Dec 2026 12:00:00 GMT<\/pubDate>/);
	assert.doesNotMatch(feed, /sparkle:channel/, "a stable update names no channel, so every app sees it");
	assert.match(
		feed,
		/<description sparkle:format="markdown">### Fixed\n\n- Something fixed.<\/description>/,
		"What's new is inside the feed, so its signature covers it",
	);
	assert.doesNotMatch(feed, /releaseNotesLink/, "nothing the signature does not cover");
	assert.match(feed, /<channel>\n\t\t<sparkle:bundleIdentifier>net.midego.kite<\/sparkle:bundleIdentifier>\n/);
	assert.ok(feed.indexOf("<item>") < feed.indexOf("</channel>"));
});

test("a beta update names its channel, and the newest comes first", () => {
	let feed = addItem(emptyFeed(), item(100));
	feed = addItem(feed, item(105, "beta", "0.3.0-beta.1"));
	const items = feedItems(feed);
	assert.deepEqual(
		items.map(({ build, channel }) => [build, channel]),
		[
			["105", "beta"],
			["100", "stable"],
		],
	);
	assert.match(items[0].text, /<sparkle:channel>beta<\/sparkle:channel>/);
});

test("the same build published again replaces itself, and each channel keeps its newest", () => {
	let feed = emptyFeed();
	for (let build = 1; build <= 4; build += 1) feed = addItem(feed, item(build, "beta"), 2);
	feed = addItem(feed, item(10), 2);
	feed = addItem(feed, item(10), 2);
	assert.deepEqual(
		feedItems(feed).map(({ build }) => build),
		["10", "4", "3"],
	);
});

test("a Beta and the Stable release of the same build both stay, whichever is published last", () => {
	const beta = { ...item(20, "beta"), url: "https://kite-updates.midego.net/macos/Kite-0.2.0-20-beta.zip" };
	for (const feed of [addItem(addItem("", item(20)), beta), addItem(addItem("", beta), item(20))]) {
		assert.deepEqual(
			feedItems(feed)
				.map(({ build, channel }) => `${build} ${channel}`)
				.sort(),
			["20 beta", "20 stable"],
		);
	}
});

test("a signed feed loses its old signature before an update is added", () => {
	const signedFeed = [
		'<?xml version="1.0" encoding="utf-8"?>',
		"<!-- sparkle-sign-warning:",
		"IMPORTANT: This file was signed by Sparkle. -->",
		addItem("", item(1)).replace(/^<\?xml[^\n]*\n/, ""),
		"<!-- sparkle-signatures:",
		"edSignature: abc=",
		"length: 99",
		"-->",
		"",
	].join("\n");
	assert.doesNotMatch(stripSignature(signedFeed), /sparkle-sign/);
	const feed = addItem(signedFeed, item(2));
	assert.doesNotMatch(feed, /sparkle-sign/);
	assert.equal(feedItems(feed).length, 2);
});

test("what cannot go into a feed is refused", () => {
	assert.throws(() => addItem("", { ...item(1), url: "http://example.net/Kite.zip" }), /url must be https/);
	assert.throws(() => addItem("", { ...item(1), channel: "nightly" }), /bad channel/);
	assert.throws(() => addItem("", { ...item(1), version: "1.0" }), /bad version/);
	assert.throws(() => addItem("", { ...item(1), build: "12a" }), /bad build/);
	assert.throws(() => addItem("", { ...item(1), signature: 'x" onload="' }), /bad EdDSA signature/);
	assert.throws(() => parseSigned("Error: no key"), /no signature/);
	assert.throws(() => addItem("<rss></rss>", item(1)), /no <channel>/);
});

test("text in an update is escaped, and the feed names its app once", () => {
	const feed = addItem("", { ...item(1), notes: "- a & b <script>alert(1)</script> ]]>" });
	assert.match(feed, /- a &amp; b &lt;script&gt;alert\(1\)&lt;\/script&gt; \]\]&gt;<\/description>/);
	const again = addItem(feed, item(2));
	assert.equal(again.match(/<sparkle:bundleIdentifier>/g)?.length, 1);
	assert.doesNotMatch(addItem("", { ...item(3), notes: "  \n" }), /<description/, "no notes, no description");
	assert.throws(() => addItem("", { ...item(4), notes: "x".repeat(64 * 1024 + 1) }), /notes are over/);
	assert.throws(() => addItem("", { ...item(5), bundleId: "kite" }), /bad bundle id/);
	assert.throws(() => addItem("", { ...item(5), bundleId: undefined }), /bad bundle id/);
});

test("the public key of a private key, and a signature that verifies only with it", () => {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
	const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
	assert.equal(publicKeyOf(`${seed.toString("base64")}\n`), raw.toString("base64"));
	assert.equal(
		publicKeyOf(Buffer.concat([Buffer.alloc(64, 7), raw]).toString("base64")),
		raw.toString("base64"),
		"an older 96-byte key ends with its public key",
	);
	assert.throws(() => publicKeyOf("c2hvcnQ="), /not 32/);
	assert.throws(() => publicKeyOf("not base64!"), /not base64/);

	const archive = Buffer.from("an update");
	const signature = sign(null, archive, privateKey).toString("base64");
	assert.equal(verifies(archive, signature, raw.toString("base64")), true);
	assert.equal(verifies(Buffer.from("another update"), signature, raw.toString("base64")), false);
	const other = generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" }).subarray(-32);
	assert.equal(verifies(archive, signature, other.toString("base64")), false);
	assert.throws(() => verifies(archive, signature, ""), /not base64/);
});

test("the archives a feed stopped listing are named, so they can be deleted", () => {
	let before = emptyFeed();
	for (let build = 1; build <= 3; build += 1) before = addItem(before, item(build, "beta"), 2);
	before = addItem(before, item(10), 2);
	const after = addItem(before, item(11, "beta"), 2);
	assert.deepEqual(droppedUrls(before, after), ["https://kite-updates.midego.net/macos/Kite-0.2.0-2.zip"]);
	assert.deepEqual(droppedUrls(after, addItem(after, item(11, "beta"), 2)), [], "the same build again drops nothing");
	assert.deepEqual(droppedUrls("", after), []);
});
