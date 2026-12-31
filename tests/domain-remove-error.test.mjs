import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { root } from "./support/modules-bundle.mjs";

/** The card on Admin → Domains says why removing its domain failed. */
const outDir = makeBundleDirectory("kite-domain-remove-");
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({
	entryPoints: [join(root, "src/app/(admin)/domains/DomainItemCard.tsx")],
	outfile: join(outDir, "card.mjs"),
	bundle: true,
	absWorkingDir: root,
	platform: "node",
	format: "esm",
	jsx: "automatic",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
	sourcemap: "inline",
});
const { default: DomainItemCard } = await import(pathToFileURL(join(outDir, "card.mjs")).href);
const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");

const REASON = "The database is being restored. Try again when the restore has finished.";
const failed = { isPending: false, isError: true, variables: "domain-1", error: new Error(REASON), mutate() {} };

const card = (id, remove) =>
	renderToStaticMarkup(
		createElement(DomainItemCard, {
			item: { id, hostname: `${id}.example.com`, status: "active" },
			remove,
			onToggleDns() {},
		}),
	);

test("the card of a domain that could not be removed says why, as an alert", () => {
	assert.match(card("domain-1", failed), new RegExp(`<div role="alert"[^>]*>${REASON}</div>`));
});

test("no other card says it, and no card says anything while nothing failed", () => {
	assert.doesNotMatch(card("domain-2", failed), /role="alert"/);
	assert.doesNotMatch(card("domain-1", { ...failed, isError: false, error: null }), /role="alert"/);
});
