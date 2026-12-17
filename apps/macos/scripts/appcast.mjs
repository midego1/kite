// The Sparkle appcast (docs/macos-release.md): adds one update to the feed Kite for macOS reads and keeps the newest
// few of each channel. Stable items carry no channel, so every installation sees them; Beta items carry
// <sparkle:channel>beta</sparkle:channel>, which only an app that allows Beta is offered.
//
// The feed is ours alone, so it is read with simple patterns rather than a full XML parser. A signed feed carries
// Sparkle's signature in comments; those are dropped here, and scripts/publish-update.sh signs the result again.
// What's new goes inside the feed, as Markdown in each item's <description>, so the feed's signature covers it (a
// signed feed cannot point at release notes elsewhere unless those are signed too), and the feed names the app it is
// for (<sparkle:bundleIdentifier>, which the app requires: SURequireFeedBundleIdentifier).
//
//   node scripts/appcast.mjs --feed appcast.xml --out appcast.xml --version 0.2.0 --build 1234 --channel stable \
//     --url https://…/Kite-0.2.0-1234.zip --signed 'sparkle:edSignature="…" length="…"' --bundle-id net.midego.kite \
//     [--notes-file notes.md]
//
// --feed may name a file that does not exist yet: the feed then starts empty. --dropped, if given, names a file that
// gets the archive addresses of the updates the feed no longer lists, one a line, for publish-update.sh to delete. Two checks run before anything is
// published, so a key that does not match the app's can never ship an update every installation refuses:
//
//   node scripts/appcast.mjs public-key <<<"$SPARKLE_ED_PRIVATE_KEY"     the public key of the private key on stdin
//   node scripts/appcast.mjs verify --file Kite.zip --signed '…' --public-key <SUPublicEDKey>

import { createPrivateKey, createPublicKey, verify } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { VERSION_PATTERN } from "./release-notes.mjs";

/** The most What's new text one update carries. */
export const MAX_NOTES_BYTES = 64 * 1024;
/** How many updates of each channel the feed keeps. */
export const KEEP_PER_CHANNEL = 10;
/** The oldest macOS the app runs on (LSMinimumSystemVersion). */
export const MINIMUM_SYSTEM = "14.0";
export const CHANNELS = ["stable", "beta"];

const SPARKLE_NAMESPACE = "http://www.andymatuschak.org/xml-namespaces/sparkle";

/** Escapes text for an XML element or a double-quoted attribute. */
export function escapeXml(text) {
	return String(text)
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");
}

/** The feed without Sparkle's signature comments (`sparkle-signatures`, `sparkle-sign-warning`). */
export function stripSignature(xml) {
	return xml.replace(/[ \t]*<!-- sparkle-sign(?:atures|-warning):[\s\S]*?-->[ \t]*\r?\n?/g, "");
}

/** A feed with no updates yet. */
export function emptyFeed() {
	return [
		'<?xml version="1.0" encoding="utf-8"?>',
		`<rss version="2.0" xmlns:sparkle="${SPARKLE_NAMESPACE}">`,
		"\t<channel>",
		"\t\t<title>Kite for macOS</title>",
		"\t\t<language>en</language>",
		"\t</channel>",
		"</rss>",
		"",
	].join("\n");
}

/** The feed naming `bundleId` as the one app it is for, once, first in its <channel>. */
export function withBundleIdentifier(xml, bundleId) {
	if (!/<channel>/.test(xml) || !xml.includes("</channel>")) throw new Error("the feed has no <channel>");
	const without = xml.replace(/[ \t]*<sparkle:bundleIdentifier>[^<]*<\/sparkle:bundleIdentifier>[ \t]*\r?\n?/g, "");
	return without.replace(
		/<channel>\r?\n?/,
		(open) => `${open.trimEnd()}\n\t\t<sparkle:bundleIdentifier>${escapeXml(bundleId)}</sparkle:bundleIdentifier>\n`,
	);
}

/** What `sign_update` printed for an archive: its EdDSA signature and length. */
export function parseSigned(text) {
	const signature = /sparkle:edSignature="([A-Za-z0-9+/=]+)"/.exec(text)?.[1];
	const length = /length="(\d+)"/.exec(text)?.[1];
	if (!signature || !length) throw new Error("sign_update printed no signature and length");
	return { signature, length: Number(length) };
}

/** Checks an update before it goes into the feed; throws with the first problem. */
export function checkItem(item) {
	if (!VERSION_PATTERN.test(item.version)) throw new Error(`bad version ${item.version}`);
	if (!/^\d+$/.test(String(item.build))) throw new Error(`bad build number ${item.build}`);
	if (!CHANNELS.includes(item.channel)) throw new Error(`bad channel ${item.channel}`);
	if (!URL.canParse(item.url) || new URL(item.url).protocol !== "https:") throw new Error("the url must be https");
	if (item.notes !== undefined && typeof item.notes !== "string") throw new Error("the notes must be text");
	if (item.notes !== undefined && Buffer.byteLength(item.notes) > MAX_NOTES_BYTES) {
		throw new Error(`the notes are over ${MAX_NOTES_BYTES} bytes`);
	}
	if (!/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(item.bundleId ?? ""))
		throw new Error(`bad bundle id ${item.bundleId}`);
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(item.signature)) throw new Error("bad EdDSA signature");
	if (!Number.isSafeInteger(item.length) || item.length <= 0) throw new Error("bad length");
}

/** One `<item>` of the feed. */
export function renderItem(item) {
	const lines = [
		"\t\t<item>",
		`\t\t\t<title>Kite ${escapeXml(item.version)}</title>`,
		`\t\t\t<pubDate>${escapeXml(item.date.toUTCString())}</pubDate>`,
		`\t\t\t<sparkle:version>${escapeXml(item.build)}</sparkle:version>`,
		`\t\t\t<sparkle:shortVersionString>${escapeXml(item.version)}</sparkle:shortVersionString>`,
		`\t\t\t<sparkle:minimumSystemVersion>${MINIMUM_SYSTEM}</sparkle:minimumSystemVersion>`,
		"\t\t\t<sparkle:hardwareRequirements>arm64</sparkle:hardwareRequirements>",
	];
	if (item.channel !== "stable") lines.push(`\t\t\t<sparkle:channel>${escapeXml(item.channel)}</sparkle:channel>`);
	if (item.notes?.trim()) {
		lines.push(`\t\t\t<description sparkle:format="markdown">${escapeXml(item.notes.trim())}</description>`);
	}
	lines.push(
		`\t\t\t<enclosure url="${escapeXml(item.url)}" length="${item.length}" type="application/octet-stream" sparkle:edSignature="${escapeXml(item.signature)}"/>`,
		"\t\t</item>",
	);
	return lines.join("\n");
}

/** The items of a feed, as written, with the build and channel of each. */
export function feedItems(xml) {
	return [...xml.matchAll(/[ \t]*<item>[\s\S]*?<\/item>/g)].map(([text]) => ({
		text,
		build: /<sparkle:version>([^<]*)<\/sparkle:version>/.exec(text)?.[1] ?? "",
		channel: /<sparkle:channel>([^<]*)<\/sparkle:channel>/.exec(text)?.[1] ?? "stable",
	}));
}

/**
 * The feed with `item` added first. An item of the same build and channel is replaced (the same build published
 * again); one of the same build on the other channel stays (a Beta and the Stable release made of the same commit).
 * Each channel keeps its newest `keep` items; the feed's other parts stay as they were.
 */
export function addItem(xml, item, keep = KEEP_PER_CHANNEL) {
	checkItem(item);
	const feed = withBundleIdentifier(stripSignature(xml.trim() ? xml : emptyFeed()), item.bundleId);
	const kept = new Map(CHANNELS.map((channel) => [channel, item.channel === channel ? 1 : 0]));
	const items = [renderItem(item)];
	for (const old of feedItems(feed)) {
		if (old.build === String(item.build) && old.channel === item.channel) continue;
		const count = kept.get(old.channel) ?? 0;
		if (count >= keep) continue;
		kept.set(old.channel, count + 1);
		items.push(old.text.replace(/^[ \t]*/, "\t\t"));
	}
	const withoutItems = feed.replace(/[ \t]*<item>[\s\S]*?<\/item>[ \t]*\r?\n?/g, "");
	return withoutItems.replace(/([ \t]*)<\/channel>/, (_, indent) => `${items.join("\n")}\n${indent}</channel>`);
}

/** The archive addresses `before` lists and `after` does not: the updates a new feed dropped. */
export function droppedUrls(before, after) {
	const urls = (xml) =>
		feedItems(xml)
			.map(({ text }) => /<enclosure\b[^>]*\burl="([^"]*)"/.exec(text)?.[1])
			.filter(Boolean)
			.map((url) =>
				url
					.replaceAll("&quot;", '"')
					.replaceAll("&apos;", "'")
					.replaceAll("&lt;", "<")
					.replaceAll("&gt;", ">")
					.replaceAll("&amp;", "&"),
			);
	const kept = new Set(urls(after));
	return [...new Set(urls(before))].filter((url) => !kept.has(url));
}

// DER prefixes of an Ed25519 key: PKCS #8 around a 32-byte seed, and SubjectPublicKeyInfo around a public key.
const ED25519_PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");

function base64Bytes(text, what) {
	const trimmed = String(text).trim();
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) throw new Error(`${what} is not base64`);
	return Buffer.from(trimmed, "base64");
}

/**
 * The public key (base64, as SUPublicEDKey holds it) of a private key exported with `generate_keys -x`: a 32-byte
 * seed, or the 96 bytes of older keys whose last 32 are the public key.
 */
export function publicKeyOf(privateKey) {
	const bytes = base64Bytes(privateKey, "the private key");
	if (bytes.length === 96) return bytes.subarray(64).toString("base64");
	if (bytes.length !== 32) throw new Error(`the private key has ${bytes.length} bytes, not 32 (a seed) or 96`);
	const key = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8, bytes]), format: "der", type: "pkcs8" });
	return createPublicKey(key).export({ format: "der", type: "spki" }).subarray(ED25519_SPKI.length).toString("base64");
}

/** Whether `signature` (base64) is the Ed25519 signature of `bytes` by `publicKey` (base64). */
export function verifies(bytes, signature, publicKey) {
	const raw = base64Bytes(publicKey, "the public key");
	if (raw.length !== 32) throw new Error("the public key is not 32 bytes");
	const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI, raw]), format: "der", type: "spki" });
	return verify(null, bytes, key, base64Bytes(signature, "the signature"));
}

function argumentsOf(argv) {
	const named = {};
	for (let index = 0; index < argv.length; index += 2) {
		const [name, value] = [argv[index], argv[index + 1]];
		if (!name?.startsWith("--") || value === undefined) throw new Error(`expected --name value, got ${name}`);
		named[name.slice(2)] = value;
	}
	return named;
}

function main() {
	const [command] = process.argv.slice(2);
	if (command === "public-key") {
		console.log(publicKeyOf(readFileSync(0, "utf8")));
		return;
	}
	if (command === "verify") {
		const named = argumentsOf(process.argv.slice(3));
		const { signature, length } = parseSigned(named.signed ?? "");
		const bytes = readFileSync(named.file);
		if (bytes.length !== length)
			throw new Error(`${named.file} has ${bytes.length} bytes, the signature says ${length}`);
		if (!verifies(bytes, signature, named["public-key"] ?? "")) {
			throw new Error(`the signature of ${named.file} does not verify with the app's public key`);
		}
		console.log(`${named.file} verifies with the app's public key.`);
		return;
	}
	const named = argumentsOf(process.argv.slice(2));
	for (const required of ["feed", "out", "version", "build", "channel", "url", "signed", "bundle-id"]) {
		if (!named[required]) throw new Error(`--${required} is required`);
	}
	const feed = existsSync(named.feed) ? readFileSync(named.feed, "utf8") : "";
	const { signature, length } = parseSigned(named.signed);
	const item = {
		version: named.version,
		build: named.build,
		channel: named.channel,
		url: named.url,
		notes: named["notes-file"] ? readFileSync(named["notes-file"], "utf8") : undefined,
		bundleId: named["bundle-id"],
		signature,
		length,
		date: new Date(),
	};
	const updated = addItem(feed, item);
	writeFileSync(named.out, updated);
	if (named.dropped) {
		const dropped = droppedUrls(feed, updated);
		writeFileSync(named.dropped, dropped.map((url) => `${url}\n`).join(""));
	}
	console.log(`The feed now offers Kite ${item.version} (build ${item.build}) on ${item.channel}.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	try {
		main();
	} catch (error) {
		console.error(`appcast: ${error.message}`);
		process.exit(1);
	}
}
