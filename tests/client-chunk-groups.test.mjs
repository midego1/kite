import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import {
	CLIENT_CHUNK_TIERS,
	assignChunkTiers,
	clientChunkGroups,
	isPublicClientEntry,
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
		["app", "shell", "dashboard", "mail", "compose"],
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

/** A graph from `{ id: { imports, lazy } }`; `pages` are the client components the server's pages load. */
function graphOf(modules, { pages = [], publicPages = [] } = {}) {
	const all = { entry: { imports: [], lazy: ["refs"] }, refs: { imports: [], lazy: pages }, ...modules };
	return {
		moduleIds: Object.keys(all),
		importsOf: (id) => all[id]?.imports ?? [],
		dynamicImportsOf: (id) => all[id]?.lazy ?? [],
		isEntry: (id) => id === "entry",
		isClientReferences: (id) => id === "refs",
		isPublicEntry: (id) => publicPages.includes(id),
	};
}

const TIERS = [{ name: "app" }, { name: "shell" }, { name: "mail" }, { name: "compose", alone: true }];
const ROOTS = new Map([
	["app", ["entry"]],
	["shell", ["frame"]],
	["mail", ["list"]],
	["compose", ["composer"]],
]);

test("a module goes to the first tier that reaches it through static imports", () => {
	const graph = graphOf(
		{
			entry: { imports: ["react", "shared"], lazy: ["refs"] },
			frame: { imports: ["shared", "sidebar"], lazy: ["composer", "lazy"] },
			sidebar: { imports: ["icon"] },
			list: { imports: ["frame", "icon", "row", "shared"] },
			row: { imports: ["reader"] },
			reader: { imports: ["row"] },
			composer: { imports: ["editor"] },
			lazy: { imports: ["icon", "only-lazy"] },
		},
		{ pages: ["frame", "list"] },
	);
	const assigned = assignChunkTiers(TIERS, ROOTS, graph);
	assert.deepEqual(Object.fromEntries(assigned), {
		entry: "app",
		react: "app",
		shared: "app",
		frame: "shell",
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

test("what a public page shares with the signed-in app goes to the chunk every page loads", () => {
	const graph = graphOf(
		{
			frame: { imports: ["label", "sidebar"] },
			label: { imports: ["label-base"] },
			list: { imports: ["frame", "row"] },
			login: { imports: ["label", "login-form"] },
			settings: { imports: ["sidebar", "row-preview"] },
			"row-preview": { imports: ["row-utils"] },
			row: { imports: ["row-utils"] },
		},
		{ pages: ["frame", "list", "login", "settings"], publicPages: ["login"] },
	);
	const assigned = assignChunkTiers(TIERS, ROOTS, graph);
	// The sign-in page uses the label: it and what it imports leave the shell, so that page never downloads it.
	assert.equal(assigned.get("label"), "app");
	assert.equal(assigned.get("label-base"), "app");
	assert.equal(assigned.get("sidebar"), "shell");
	// A settings page uses one helper of the list: it moves to the shell, which a signed-in page has anyway.
	assert.equal(assigned.get("row-utils"), "shell");
	assert.equal(assigned.get("row"), "mail");
	// The pages' own code is in no tier.
	for (const id of ["login", "login-form", "settings", "row-preview"]) assert.equal(assigned.has(id), false, id);
});

test("an entry that reaches a tier's root needs that whole chunk, so it moves nothing out of it", () => {
	const graph = graphOf(
		{
			frame: { imports: ["sidebar"], lazy: ["composer"] },
			list: { imports: ["frame", "row"] },
			inbox: { imports: ["list"] },
			review: { imports: ["composer"] },
			composer: { imports: ["editor", "row"] },
		},
		{ pages: ["frame", "inbox", "review"] },
	);
	const assigned = assignChunkTiers(TIERS, ROOTS, graph);
	// The Inbox page is inside the mail tier, and a page that embeds the composer is inside compose.
	assert.equal(assigned.get("list"), "mail");
	assert.equal(assigned.get("editor"), "compose");
	// The composer loads alone on every signed-in page, where the mail chunk may be missing: what it shares
	// with the list moves to the shell.
	assert.equal(assigned.get("row"), "shell");
});

test("a lazy module counts as running wherever the code that imports it does", () => {
	const graph = graphOf(
		{
			entry: { imports: ["toast"], lazy: ["refs", "dialog"] },
			frame: { imports: ["sidebar", "menu"], lazy: ["tour"] },
			list: { imports: ["frame", "row", "chip"], lazy: ["lanes"] },
			// Loaded from the entry, so possibly on a public page.
			dialog: { imports: ["menu"] },
			// Loaded by the shell.
			tour: { imports: ["chip"], lazy: ["tour-step"] },
			"tour-step": { imports: ["row"] },
			// Loaded by the list only.
			lanes: { imports: ["row"] },
		},
		{ pages: ["frame", "list"] },
	);
	const assigned = assignChunkTiers(TIERS, ROOTS, graph);
	assert.equal(assigned.get("menu"), "app");
	assert.equal(assigned.get("chip"), "shell");
	// The tour's own lazy step runs where the tour does (the shell), so the row it uses moves there too.
	assert.equal(assigned.get("row"), "shell");
	assert.equal(assigned.get("sidebar"), "shell");
});

test("a chunk only ever imports chunks of the same or an earlier tier", () => {
	const graph = graphOf(
		{
			entry: { imports: ["a"], lazy: ["refs", "dialog"] },
			frame: { imports: ["a", "b", "c"], lazy: ["composer"] },
			b: { imports: ["c", "d"] },
			list: { imports: ["frame", "e", "f"] },
			e: { imports: ["f", "b", "g"] },
			f: { imports: ["g"] },
			composer: { imports: ["f", "h"] },
			h: { imports: ["e"] },
			login: { imports: ["d"] },
			settings: { imports: ["g", "h"] },
			dialog: { imports: ["c"] },
		},
		{ pages: ["frame", "list", "login", "settings"], publicPages: ["login"] },
	);
	const assigned = assignChunkTiers(TIERS, ROOTS, graph);
	const order = TIERS.map((tier) => tier.name);
	for (const [id, tier] of assigned) {
		for (const imported of graph.importsOf(id)) {
			assert.ok(assigned.has(imported), `${id} -> ${imported}`);
			assert.ok(order.indexOf(assigned.get(imported)) <= order.indexOf(tier), `${id} (${tier}) -> ${imported}`);
		}
	}
});

test("client components of signed-out pages are told apart by their path", () => {
	for (const file of [
		"src/app/(auth)/login/login-client.tsx",
		"src/app/home-mailbox.tsx",
		"src/app/not-found.tsx",
		"src/app/book/[userId]/page.tsx",
		"src/app/d/[token]/public-drive-states.tsx",
		"src/components/auth/auth-shell.tsx",
		"src/components/glass/public-sky.tsx",
	]) {
		assert.equal(isPublicClientEntry(`/repo/${file}`, "/repo"), true, file);
	}
	for (const file of [
		"src/app/(dashboard)/inbox/page.tsx",
		"src/app/(settings)/settings/export/page.tsx",
		"src/components/settings/appearance-settings.tsx",
		"src/components/providers.tsx",
	]) {
		assert.equal(isPublicClientEntry(`/repo/${file}`, "/repo"), false, file);
	}
	assert.equal(isPublicClientEntry("/elsewhere/src/app/home-mailbox.tsx", "/repo"), false);
	assert.equal(isPublicClientEntry("\0virtual:entry", "/repo"), false);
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
		["app", "shell", "dashboard", "mail", "compose"],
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
	const refs = "\0virtual:vite-rsc/client-references";
	const graph = {
		"/repo/src/entry.ts": { importedIds: ["/repo/src/shared.ts"], dynamicallyImportedIds: [refs], isEntry: true },
		[refs]: { importedIds: [], dynamicallyImportedIds: ["/repo/src/list.ts"] },
		"/repo/src/shared.ts": { importedIds: [] },
		"/repo/src/list.ts": {
			importedIds: ["/repo/src/shared.ts", "/repo/src/row.ts"],
			dynamicallyImportedIds: ["/repo/src/lazy.ts"],
		},
		"/repo/src/row.ts": { importedIds: [] },
		"/repo/src/lazy.ts": { importedIds: ["/repo/src/row.ts", "/repo/src/own.ts"] },
		"/repo/src/own.ts": { importedIds: [] },
	};
	const context = {
		getModuleIds: () => Object.keys(graph)[Symbol.iterator](),
		getModuleInfo: (id) => graph[id] ?? null,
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
			[false, false],
			[true, false],
			[false, true],
			[false, true],
			[false, false],
			[false, false],
		],
	);

	// A tier whose root is gone fails the build instead of silently producing hundreds of files again.
	plugin.buildStart.call(context);
	plugin.moduleParsed.call(context, { id: "/repo/src/entry.ts" });
	assert.throws(() => plugin.buildEnd.call(context), /"mail" tier/);

	// So does a build without the module that loads the pages' client components: nothing would tell pages apart.
	delete graph[refs];
	plugin.buildStart.call(context);
	for (const id of Object.keys(graph)) plugin.moduleParsed.call(context, { id });
	assert.throws(() => plugin.buildEnd.call(context), /client components/);
});
