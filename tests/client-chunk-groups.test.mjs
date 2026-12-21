import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
	CLIENT_CHUNK_TIERS,
	assignChunkTiers,
	clientChunkGroups,
	isTierRoot,
} from "../scripts/client-chunk-groups.mjs";

const root = path.resolve(import.meta.dirname, "..");

test("every tier root that is a file exists, so a moved file fails here and not only in the build", () => {
	for (const tier of CLIENT_CHUNK_TIERS) {
		assert.ok(tier.roots.length > 0, tier.name);
		for (const file of tier.roots.filter((entry) => typeof entry === "string")) {
			assert.ok(existsSync(path.join(root, file)), `${tier.name}: ${file}`);
		}
	}
	assert.deepEqual(
		CLIENT_CHUNK_TIERS.map((tier) => tier.name),
		["app", "shell", "mail", "compose"],
	);
});

test("a root is matched by its path from the project root, whatever query the bundler adds", () => {
	const tier = { name: "shell", roots: ["src/app/(dashboard)/shell-frame.tsx", /virtual-entry/] };
	assert.equal(isTierRoot(tier, "/repo/src/app/(dashboard)/shell-frame.tsx", "/repo"), true);
	assert.equal(isTierRoot(tier, "/repo/src/app/(dashboard)/shell-frame.tsx?v=1", "/repo/"), true);
	assert.equal(isTierRoot(tier, "/other/src/app/(dashboard)/shell-frame.tsx", "/repo"), false);
	assert.equal(isTierRoot(tier, "/repo/src/app/(dashboard)/shell-frame.tsx.bak", "/repo"), false);
	assert.equal(isTierRoot(tier, "\0virtual-entry", "/repo"), true);
});

test("a module goes to the first tier that reaches it through static imports", () => {
	const imports = {
		entry: ["react", "shared"],
		shell: ["shared", "sidebar"],
		sidebar: ["icon"],
		list: ["icon", "row", "shared"],
		row: ["reader"],
		reader: ["row"],
		composer: ["row", "editor"],
		lazy: ["icon", "only-lazy"],
	};
	const tiers = [{ name: "app" }, { name: "shell" }, { name: "mail" }, { name: "compose" }];
	const roots = new Map([
		["app", ["entry"]],
		["shell", ["shell"]],
		["mail", ["list"]],
		["compose", ["composer"]],
	]);
	const assigned = assignChunkTiers(tiers, roots, (id) => imports[id] ?? []);
	assert.deepEqual(Object.fromEntries(assigned), {
		entry: "app",
		react: "app",
		shared: "app",
		shell: "shell",
		sidebar: "shell",
		icon: "shell",
		list: "mail",
		row: "mail",
		reader: "mail",
		composer: "compose",
		editor: "compose",
	});
	// Code only a lazy chunk reaches stays with the bundler's own splitting.
	assert.equal(assigned.has("lazy"), false);
	assert.equal(assigned.has("only-lazy"), false);
});

test("a tier never holds a module an earlier tier needs, so chunks import only earlier tiers", () => {
	const imports = { a: ["b"], b: ["c"], c: [], d: ["b", "e"], e: ["c"] };
	const assigned = assignChunkTiers(
		[{ name: "first" }, { name: "second" }],
		new Map([
			["first", ["a"]],
			["second", ["d"]],
		]),
		(id) => imports[id],
	);
	const order = ["first", "second"];
	for (const [id, tier] of assigned) {
		for (const imported of imports[id]) {
			assert.ok(order.indexOf(assigned.get(imported)) <= order.indexOf(tier), `${id} -> ${imported}`);
		}
	}
});

test("the plugin adds one group per tier after the groups vinext set, and refuses a build without them", () => {
	const plugin = clientChunkGroups();
	const existing = { name: () => null };
	const config = { build: { rolldownOptions: { output: { codeSplitting: { minSize: 10_000, groups: [existing] } } } } };
	plugin.configEnvironment("client", config);
	const { codeSplitting } = config.build.rolldownOptions.output;
	assert.equal(codeSplitting.minSize, 10_000);
	assert.equal(codeSplitting.groups[0], existing);
	assert.deepEqual(
		codeSplitting.groups.slice(1).map((group) => group.name),
		["app", "shell", "mail", "compose"],
	);
	// Before the module graph is known nothing is claimed.
	assert.equal(codeSplitting.groups[1].test("/repo/src/components/providers.tsx"), false);

	const server = { build: {} };
	assert.equal(plugin.configEnvironment("rsc", server), undefined);
	assert.deepEqual(server, { build: {} });
	assert.throws(
		() => plugin.configEnvironment("client", { build: { rolldownOptions: { output: {} } } }),
		/code splitting/,
	);
});

test("the plugin assigns tiers from the modules the build parsed", () => {
	const plugin = clientChunkGroups({
		tiers: [
			{ name: "app", roots: ["src/entry.ts"] },
			{ name: "mail", roots: ["src/list.ts"] },
		],
	});
	const config = { build: { rolldownOptions: { output: { codeSplitting: { groups: [] } } } } };
	plugin.configResolved({ root: "/repo" });
	plugin.configEnvironment("client", config);
	const graph = {
		"/repo/src/entry.ts": ["/repo/src/shared.ts"],
		"/repo/src/shared.ts": [],
		"/repo/src/list.ts": ["/repo/src/shared.ts", "/repo/src/row.ts"],
		"/repo/src/row.ts": [],
		"/repo/src/lazy.ts": ["/repo/src/row.ts"],
	};
	const context = {
		getModuleInfo: (id) => ({ importedIds: graph[id] }),
		error(message) {
			throw new Error(message);
		},
	};
	plugin.buildStart.call(context);
	for (const id of Object.keys(graph)) plugin.moduleParsed.call(context, { id });
	plugin.buildEnd.call(context);
	const [app, mail] = config.build.rolldownOptions.output.codeSplitting.groups;
	assert.deepEqual(
		Object.keys(graph).map((id) => [app.test(id), mail.test(id)]),
		[
			[true, false],
			[true, false],
			[false, true],
			[false, true],
			[false, false],
		],
	);

	// A tier whose root is gone fails the build instead of silently producing hundreds of files again.
	plugin.buildStart.call(context);
	plugin.moduleParsed.call(context, { id: "/repo/src/entry.ts" });
	assert.throws(() => plugin.buildEnd.call(context), /"mail" tier/);
});
