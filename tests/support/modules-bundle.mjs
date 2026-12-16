import { rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { makeBundleDirectory } from "./bundle-directory.mjs";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * The handler modules reach real services (database, IMAP, calendar tools, the automatic-reading actions)
 * that these tests never call.
 * Bundling them would re-bundle gated utility files with different tree-shaking and anonymous function
 * names, which the per-file coverage merge reads as extra uncovered functions, so core-facing imports
 * from a module's server.ts resolve to an inert stub. The `refs` resolvers are the exception: they only
 * read the module's own tables, and the record ref tests run them against a migrated test database.
 */
const SERVICES =
	/^@\/(db(\/|$)|lib\/cloudflare$|lib\/calendar\/tools$|lib\/booking\/|lib\/import\/|lib\/agent\/auto-read\/)/;
const stubServiceImports = {
	name: "stub-service-imports",
	setup(build) {
		build.onResolve({ filter: SERVICES }, (args) =>
			/src\/lib\/modules\/[a-z]+\/server\.ts$/.test(args.importer) && !args.path.endsWith("/refs")
				? { path: args.path, namespace: "stub" }
				: undefined,
		);
		build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
			contents: "module.exports = new Proxy({}, { get: () => () => undefined });",
			loader: "js",
		}));
	},
};

/**
 * Bundles the module platform sources the way the other app tests bundle theirs. `sourcemap: false` keeps a test that
 * bundles a wide slice of the app out of the coverage of gated utility files it reaches but never calls (the per-file
 * merge would count their functions as uncovered); such a test's own gated files need a unit test of their own.
 */
export async function bundleModules(prefix, exports, { sourcemap = "inline" } = {}) {
	const directory = makeBundleDirectory(prefix);
	after(() => rmSync(directory, { recursive: true, force: true }));
	await build({
		stdin: {
			contents: exports.map(([names, file]) => `export { ${names} } from "./${file}";`).join("\n"),
			resolveDir: root,
			sourcefile: "modules-test-entry.ts",
		},
		outfile: join(directory, "entry.mjs"),
		bundle: true,
		sourcemap,
		absWorkingDir: root,
		platform: "node",
		format: "esm",
		target: "node22",
		tsconfig: join(root, "tsconfig.json"),
		packages: "external",
		alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
		plugins: [stubServiceImports],
		logLevel: "silent",
	});
	return import(pathToFileURL(join(directory, "entry.mjs")).href);
}
