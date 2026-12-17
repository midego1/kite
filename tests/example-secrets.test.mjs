import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = makeBundleDirectory("kite-example-secrets-");
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({
	entryPoints: [join(root, "src/lib/security/example-secrets.ts")],
	outfile: join(outDir, "example-secrets.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "silent",
});
const { isExampleSecret } = await import(pathToFileURL(join(outDir, "example-secrets.mjs")).href);

// Values that were ever published as a default or a placeholder stay refused for good: removing one would let an
// install that kept it start accepting it. Add to this list when a new placeholder is published, never edit it down.
const EVER_PUBLISHED = [
	"a-long-random-string",
	"replace-with-a-long-random-string",
	"replace-with-openssl-rand-hex-32-output",
];

test("every placeholder that was ever published is refused, with or without surrounding spaces", () => {
	for (const value of EVER_PUBLISHED) {
		assert.equal(isExampleSecret(value), true, value);
		assert.equal(isExampleSecret(`  ${value}\n`), true, value);
	}
});

test("other values, and no value, are not example secrets", () => {
	assert.equal(isExampleSecret("f".repeat(64)), false);
	assert.equal(isExampleSecret(""), false);
	assert.equal(isExampleSecret(undefined), false);
	assert.equal(isExampleSecret(null), false);
});

test("the setup token, the encryption key and the inbound webhook all use the same list", () => {
	for (const file of [
		"src/lib/auth/setup-token-utils.ts",
		"src/lib/setup/configuration-utils.ts",
		"src/app/api/inbound/route.ts",
	]) {
		assert.match(readFileSync(join(root, file), "utf8"), /isExampleSecret\(/, file);
	}
});
