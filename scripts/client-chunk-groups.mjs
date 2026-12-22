// Groups the client build's chunks by where the app loads them, so a cold start downloads a handful of files.
//
// Left alone, the bundler gives every module shared by a different set of entries a chunk of its own: an icon or a
// small hook used by two lazy components becomes one file, and a cold /inbox downloaded about 250 scripts, 179 of
// them under 2 KB.
//
// A tier is a set of root modules, and its chunk holds what those roots reach through static imports and no earlier
// tier does. The tiers go from what every page loads to what only the mail views load. A page that loads a tier's
// roots needs all of that chunk. A page that does not, but uses one module out of it, would have to download the
// whole chunk for it, so such a module moves down to the tier its users do have (`assignChunkTiers`): what a public
// page shares with the signed-in app goes into the `app` chunk, what a settings page shares with the mail views
// into `shell`. Code only reached behind an `import()` is in no tier and keeps the bundler's own chunks.
import path from "node:path";

/** The entry vinext generates for the browser; its id is virtual, so it is matched by name. */
const BROWSER_ENTRY = /vinext-app-browser-entry/;
/** The module through which the server's pages load their client components; every one of those is an entry. */
const CLIENT_REFERENCES = /vite-rsc\/client-references/;

/**
 * `roots` are paths from the repository root, or a pattern for a module without one. Order matters: a module goes
 * to the first tier that reaches it.
 */
export const CLIENT_CHUNK_TIERS = [
	// Every page, public ones too: the browser entry and the root layout's providers.
	{ name: "app", roots: [BROWSER_ENTRY, "src/components/providers.tsx"] },
	// Every signed-in page: the frame with the sidebar.
	{ name: "shell", roots: ["src/app/(dashboard)/shell-frame.tsx"] },
	// Mail, Calendar and Booking: the shell with mail search, the tour and the assistant.
	{ name: "dashboard", roots: ["src/app/(dashboard)/dashboard-shell.tsx"] },
	// The mail views: the list and the split layout with the reader.
	{
		name: "mail",
		roots: ["src/components/messages/message-folder-page.tsx", "src/components/messages/message-split-layout.tsx"],
	},
	// The composer, which every signed-in page loads by itself once it is idle. `alone`: the tiers before it are not
	// all loaded where it runs (only the shell is), unlike the tiers above, which each come on top of the one before.
	{ name: "compose", roots: ["src/components/compose/compose-form.tsx"], alone: true },
];

/**
 * Client components of pages that work signed out (paths from the repository root). What they share with a later
 * tier goes into the `app` chunk, so the home page or the sign-in page never downloads the signed-in app's chunks.
 * Every other client component of a page counts as signed-in, where the `shell` tier is always loaded.
 */
export const PUBLIC_CLIENT_ENTRIES = [
	/^src\/app\/(\(auth\)|book|c|d|dev)\//,
	// The home page's parts, the not-found page and the root files.
	/^src\/app\/[^/]+$/,
	/^src\/components\/auth\//,
	/^src\/components\/glass\/public-/,
];

function slashed(value) {
	return value.split(path.sep).join("/");
}

/** The module's path from the project root, without the query a bundler may add; null for a module elsewhere. */
function projectPath(id, projectRoot) {
	const query = id.indexOf("?");
	const file = slashed(query === -1 ? id : id.slice(0, query));
	const base = `${slashed(projectRoot).replace(/\/$/, "")}/`;
	return file.startsWith(base) ? file.slice(base.length) : null;
}

/** Whether `id` is one of a tier's roots. */
export function isTierRoot(tier, id, projectRoot) {
	const file = projectPath(id, projectRoot);
	return tier.roots.some((root) => (typeof root === "string" ? file === root : root.test(id)));
}

/** Whether `id` is a client component of a page that works signed out. */
export function isPublicClientEntry(id, projectRoot, patterns = PUBLIC_CLIENT_ENTRIES) {
	const file = projectPath(id, projectRoot);
	return file !== null && patterns.some((pattern) => pattern.test(file));
}

function staticClosure(start, importsOf) {
	const seen = new Set();
	const queue = [start];
	while (queue.length) {
		const id = queue.pop();
		if (seen.has(id)) continue;
		seen.add(id);
		for (const imported of importsOf(id)) if (!seen.has(imported)) queue.push(imported);
	}
	return seen;
}

/** Each module's rank: the index of the first tier whose roots reach it through static imports. */
function reachedTiers(tiers, rootIds, importsOf) {
	const rank = new Map();
	tiers.forEach((tier, index) => {
		const queue = [...(rootIds.get(tier.name) ?? [])];
		while (queue.length) {
			const id = queue.pop();
			if (rank.has(id)) continue;
			rank.set(id, index);
			for (const imported of importsOf(id)) if (!rank.has(imported)) queue.push(imported);
		}
	});
	return rank;
}

/**
 * Up to which tier the chunks are certainly loaded where an entry runs, as a tier index: the tiers it is inside
 * (unless loaded `alone`), `shell` for a signed-in page's client component (`app` for a public one), and for a lazy
 * module the earliest home among the code that imports it.
 */
function entryHomes(entries, { tiers, rank, inside, users, dynamicImporters, graph, shell }) {
	const home = new Map();
	/** A tier that comes on top of the ones before it tells that those are loaded too; one loaded `alone` does not. */
	const stacked = (entry) => [...inside.get(entry)].filter((index) => !tiers[index].alone);
	const settle = (entry, floor) => home.set(entry, Math.max(floor, ...stacked(entry)));
	for (const entry of entries) {
		if (graph.isEntry(entry)) settle(entry, 0);
		else if ((dynamicImporters.get(entry) ?? []).some(graph.isClientReferences)) {
			settle(entry, graph.isPublicEntry(entry) ? 0 : shell);
		}
	}
	/** The earliest place one importer of a lazy module runs, or null while that is not known yet. */
	const importerHome = (importer) => {
		if (rank.has(importer)) return rank.get(importer);
		const homes = (users.get(importer) ?? []).map((user) => home.get(user));
		return homes.includes(undefined) ? null : Math.min(Infinity, ...homes);
	};
	// A lazy module runs wherever the code that imports it does; importers that wait on each other settle in rounds.
	for (let settled = true; settled;) {
		settled = false;
		for (const entry of entries) {
			if (home.has(entry)) continue;
			const homes = (dynamicImporters.get(entry) ?? []).map(importerHome);
			const floor = Math.min(Infinity, ...homes.filter((value) => value !== null));
			if (homes.includes(null) || floor === Infinity) continue;
			settle(entry, floor);
			settled = true;
		}
	}
	// Lazy modules that only import each other: nothing says where they run, so they count as possible anywhere.
	for (const entry of entries) if (!home.has(entry)) settle(entry, 0);
	return home;
}

/**
 * The tier of every module, as a map from module id to tier name; a module in no tier is left out.
 *
 * `graph` describes the build: `moduleIds`, `importsOf(id)` and `dynamicImportsOf(id)` (ids), `isEntry(id)` for the
 * build's own entries, `isClientReferences(id)` for the module that loads the pages' client components and
 * `isPublicEntry(id)` for the ones of signed-out pages. `rootIds` maps a tier name to the ids of its roots.
 *
 * 1. A module's tier is the first one whose roots reach it through static imports.
 * 2. An entry (a module something loads with `import()`) is inside a tier when it reaches one of that tier's roots:
 *    it needs that whole chunk. Its home is the latest tier that is certainly loaded where it runs (`entryHomes`).
 * 3. A module used by an entry outside its tier moves down to that entry's home, so that entry never downloads
 *    a chunk for one module of it. A module's dependencies move at least as far, so a chunk only ever imports
 *    chunks of earlier tiers.
 */
export function assignChunkTiers(tiers, rootIds, graph) {
	const rank = reachedTiers(tiers, rootIds, graph.importsOf);
	const dynamicImporters = new Map();
	for (const id of graph.moduleIds) {
		for (const imported of graph.dynamicImportsOf(id)) {
			dynamicImporters.set(imported, [...(dynamicImporters.get(imported) ?? []), id]);
		}
	}
	const entries = graph.moduleIds.filter((id) => graph.isEntry(id) || dynamicImporters.has(id));
	const reach = new Map(entries.map((entry) => [entry, staticClosure(entry, graph.importsOf)]));
	/** The entries that reach each module. */
	const users = new Map();
	for (const [entry, modules] of reach) {
		for (const id of modules) users.set(id, [...(users.get(id) ?? []), entry]);
	}
	/** The tiers an entry is inside: it reaches one of their roots. */
	const insideOf = (entry) =>
		tiers.flatMap((tier, index) =>
			(rootIds.get(tier.name) ?? []).some((root) => reach.get(entry).has(root)) ? [index] : [],
		);
	const inside = new Map(entries.map((entry) => [entry, new Set(insideOf(entry))]));
	const shell = Math.min(1, tiers.length - 1);
	const home = entryHomes(entries, { tiers, rank, inside, users, dynamicImporters, graph, shell });

	const assigned = new Map();
	for (const [id, own] of rank) {
		const outside = (users.get(id) ?? []).filter((entry) => !inside.get(entry).has(own));
		assigned.set(id, tiers[Math.min(own, ...outside.map((entry) => home.get(entry)))].name);
	}
	return assigned;
}

/**
 * The Vite plugin: adds one group per tier to the client build's code splitting, after the groups vinext sets
 * (React and its own runtime keep their chunks, because groups are tried in order).
 */
export function clientChunkGroups({ tiers = CLIENT_CHUNK_TIERS, publicEntries = PUBLIC_CLIENT_ENTRIES } = {}) {
	let projectRoot = process.cwd();
	/** Tier name to the ids of its roots, collected as the client build loads them. */
	const rootIds = new Map();
	let assigned = null;

	/** Rolldown asks each group in turn, tier by tier, so a module's dependencies are already taken by earlier tiers. */
	const groups = tiers.map((tier) => ({ name: tier.name, test: (id) => assigned?.get(id) === tier.name }));

	return {
		name: "kite:client-chunk-groups",
		apply: "build",
		applyToEnvironment: (environment) => environment.name === "client",
		configResolved(config) {
			projectRoot = config.root;
		},
		configEnvironment(name, config) {
			if (name !== "client") return;
			const output = config.build?.rolldownOptions?.output;
			// vinext always sets an object here; anything else means its build changed and this must be looked at again.
			if (!output || Array.isArray(output) || typeof output.codeSplitting !== "object") {
				throw new Error("kite:client-chunk-groups: the client build has no code splitting groups to add to");
			}
			output.codeSplitting = {
				...output.codeSplitting,
				groups: [...(output.codeSplitting.groups ?? []), ...groups],
			};
		},
		buildStart() {
			rootIds.clear();
			assigned = null;
		},
		moduleParsed(info) {
			for (const tier of tiers) {
				if (!isTierRoot(tier, info.id, projectRoot)) continue;
				rootIds.set(tier.name, [...(rootIds.get(tier.name) ?? []), info.id]);
			}
		},
		buildEnd(error) {
			if (error) return;
			for (const tier of tiers) {
				if (!rootIds.get(tier.name)?.length) {
					this.error(`kite:client-chunk-groups: no module matches the roots of the "${tier.name}" tier`);
				}
			}
			const moduleIds = [...this.getModuleIds()];
			// Without it every page's client component would count as a lazy module of the `app` tier.
			if (!moduleIds.some((id) => CLIENT_REFERENCES.test(id))) {
				this.error("kite:client-chunk-groups: the module that loads the pages' client components was not found");
			}
			assigned = assignChunkTiers(tiers, rootIds, {
				moduleIds,
				importsOf: (id) => this.getModuleInfo(id)?.importedIds ?? [],
				dynamicImportsOf: (id) => this.getModuleInfo(id)?.dynamicallyImportedIds ?? [],
				isEntry: (id) => this.getModuleInfo(id)?.isEntry === true,
				isClientReferences: (id) => CLIENT_REFERENCES.test(id),
				isPublicEntry: (id) => isPublicClientEntry(id, projectRoot, publicEntries),
			});
		},
	};
}
