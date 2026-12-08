import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundleDirectory = makeBundleDirectory("kite-home-metadata-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));
await build({
	entryPoints: [join(root, "src/app/home-metadata-utils.ts")],
	outfile: join(bundleDirectory, "entry.mjs"),
	bundle: true,
	sourcemap: "inline",
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	absWorkingDir: root,
	packages: "external",
	logLevel: "silent",
});
const { homeOrigin, homeShareMetadata } = await import(pathToFileURL(join(bundleDirectory, "entry.mjs")).href);

test("APP_URL names the install; without a usable one the request's own host does", () => {
	assert.equal(homeOrigin("https://mail.example.com/app/", "internal:3000", "http"), "https://mail.example.com");
	assert.equal(homeOrigin(undefined, "mail.example.com", null), "https://mail.example.com");
	assert.equal(homeOrigin("", "localhost:3000", "http"), "http://localhost:3000");
	assert.equal(homeOrigin("not an address", "mail.example.com", "https, http"), "https://mail.example.com");
	assert.equal(homeOrigin("ftp://mail.example.com", "mail.example.com", null), "https://mail.example.com");
	assert.equal(homeOrigin(undefined, null, null), null);
	assert.equal(homeOrigin(undefined, "bad host", null), null);
});

test("the home page names one address and shows Kite's card, but not under another name", () => {
	const about = { origin: "https://mail.example.com", title: "Kite", description: "Webmail." };
	const kite = homeShareMetadata({ ...about, branded: false });
	assert.equal(kite.alternates.canonical, "https://mail.example.com/");
	assert.equal(kite.openGraph.images[0].url, "https://mail.example.com/social-preview.jpg");
	assert.equal(kite.twitter.card, "summary_large_image");
	const own = homeShareMetadata({ ...about, title: "Acme Mail", branded: true });
	assert.equal(own.openGraph.images, undefined);
	assert.equal(own.twitter.card, "summary");
	assert.deepEqual(homeShareMetadata({ ...about, origin: null, branded: false }), {});
});

test("the card the page names is in public/, at the size it says", async () => {
	const about = { origin: "https://mail.example.com", title: "Kite", description: "Webmail.", branded: false };
	const [card] = homeShareMetadata(about).openGraph.images;
	const jpeg = await readFile(join(root, "public", new URL(card.url).pathname));
	// The first start-of-frame marker carries the height and width.
	let at = 2;
	while (![0xc0, 0xc1, 0xc2].includes(jpeg[at + 1])) at += 2 + jpeg.readUInt16BE(at + 2);
	assert.deepEqual([jpeg.readUInt16BE(at + 7), jpeg.readUInt16BE(at + 5)], [card.width, card.height]);
	assert.ok(jpeg.length < 200 * 1024, `${jpeg.length} bytes`);
});
