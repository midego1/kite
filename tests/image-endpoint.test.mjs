import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

const root = join(import.meta.dirname, "..");
const bundleDirectory = makeBundleDirectory("kite-image-endpoint-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));

await build({
	entryPoints: [join(root, "next.config.ts")],
	outfile: join(bundleDirectory, "next-config.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	absWorkingDir: root,
	logLevel: "silent",
});
const { default: nextConfig } = await import(pathToFileURL(join(bundleDirectory, "next-config.mjs")).href);

test("the self-hosted build switches Next's image endpoint off", async () => {
	const config = await nextConfig("phase-production-server");
	assert.equal(config.images?.unoptimized, true);
});

test("nothing in the app asks for next/image or the image endpoint", () => {
	const files = [
		join(root, "worker.ts"),
		...readdirSync(join(root, "src"), { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile() && /\.(?:[cm]?[jt]sx?)$/.test(entry.name))
			.map((entry) => join(entry.parentPath, entry.name)),
		...readdirSync(join(root, "server"), { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile() && /\.(?:[cm]?[jt]sx?)$/.test(entry.name))
			.map((entry) => join(entry.parentPath, entry.name)),
	];
	for (const file of files) {
		const text = readFileSync(file, "utf8");
		assert.doesNotMatch(text, /(?:from|require\()\s*["']next\/(?:legacy\/)?image["']/, file);
		assert.doesNotMatch(text, /\/_next\/image/, file);
	}
});
