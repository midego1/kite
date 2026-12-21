// Groups the client build's chunks by where the app loads them, so a cold start downloads a handful of files.
//
// Left alone, the bundler gives every module shared by a different set of entries a chunk of its own: an icon or a
// small hook used by two lazy components becomes one file, and a cold /inbox downloaded about 250 scripts, 179 of
// them under 2 KB. A tier is a set of root modules; every module one of its roots reaches through static imports
// goes into that tier's chunk, unless an earlier tier already reaches it. A page that loads a tier's roots loads all
// of those modules today anyway, so a tier adds no code to any page: it only changes how many files carry it.
//
// The tiers go from what every page loads to what only the mail views load. Code behind an `import()` is not
// reached, so lazy features keep their own chunks.
import path from "node:path";

/** The entry vinext generates for the browser; its id is virtual, so it is matched by name. */
const BROWSER_ENTRY = /vinext-app-browser-entry/;

/**
 * `roots` are paths from the repository root, or a pattern for a module without one. Order matters: a module goes
 * to the first tier that reaches it.
 */
export const CLIENT_CHUNK_TIERS = [
	// Every page, public ones too: the browser entry and the root layout's providers.
	{ name: "app", roots: [BROWSER_ENTRY, "src/components/providers.tsx"] },
	// Every signed-in page: the frame with the sidebar.
	{ name: "shell", roots: ["src/app/(dashboard)/shell-frame.tsx"] },
	// The mail views: their shell, the list and the split layout with the reader.
	{
		name: "mail",
		roots: [
			"src/app/(dashboard)/dashboard-shell.tsx",
			"src/components/messages/message-folder-page.tsx",
			"src/components/messages/message-split-layout.tsx",
		],
	},
	// The composer, which the mail views load once they are idle.
	{ name: "compose", roots: ["src/components/compose/compose-form.tsx"] },
];

function withoutQuery(id) {
	const query = id.indexOf("?");
	return query === -1 ? id : id.slice(0, query);
}

/** Whether `id` is one of a tier's roots. Paths are compared from `projectRoot`, with forward slashes. */
export function isTierRoot(tier, id, projectRoot) {
	const file = withoutQuery(id).split(path.sep).join("/");
	const base = projectRoot.split(path.sep).join("/").replace(/\/$/, "");
	return tier.roots.some((root) => (typeof root === "string" ? file === `${base}/${root}` : root.test(id)));
}

/**
 * The tier of every module a tier's roots reach through static imports: a map from module id to tier name.
 * `importsOf(id)` returns the ids a module imports statically.
 */
export function assignChunkTiers(tiers, rootIds, importsOf) {
	const assigned = new Map();
	for (const tier of tiers) {
		const queue = [...(rootIds.get(tier.name) ?? [])];
		while (queue.length) {
			const id = queue.pop();
			if (assigned.has(id)) continue;
			assigned.set(id, tier.name);
			for (const imported of importsOf(id)) if (!assigned.has(imported)) queue.push(imported);
		}
	}
	return assigned;
}

/**
 * The Vite plugin: adds one group to the client build's code splitting, after the groups vinext sets (React and its
 * own runtime keep their chunks, because groups are tried in order).
 */
export function clientChunkGroups({ tiers = CLIENT_CHUNK_TIERS } = {}) {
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
			assigned = assignChunkTiers(tiers, rootIds, (id) => this.getModuleInfo(id)?.importedIds ?? []);
		},
	};
}
