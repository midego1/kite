import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { JSDOM } from "jsdom";
import { migrationsDir } from "./support/module-database.mjs";
import { bundleModules, root } from "./support/modules-bundle.mjs";

const {
	SqliteDatabase,
	applyMigrations,
	createDb,
	readLayoutPreferences,
	saveLayoutPreferences,
	parseLayoutPatch,
	parseStoredLayout,
	layoutStorageEntries,
	applyStoredInboxDesign,
	inboxDesignBootstrapScript,
	GLASS_FONT_PRELOAD,
	appearanceBootstrapScript,
} = await bundleModules("kite-inbox-design-", [
	["SqliteDatabase", "server/runtime/sqlite-database.ts"],
	["applyMigrations", "server/runtime/migrate.ts"],
	["createDb", "src/db/index.ts"],
	["readLayoutPreferences, saveLayoutPreferences", "src/lib/preferences/layout.ts"],
	["parseLayoutPatch, parseStoredLayout", "src/lib/preferences/layout-utils.ts"],
	["layoutStorageEntries", "src/components/layout-preferences-utils.ts"],
	["applyStoredInboxDesign, inboxDesignBootstrapScript, GLASS_FONT_PRELOAD", "src/components/inbox-design-utils.ts"],
	["appearanceBootstrapScript", "src/components/appearance-preferences.ts"],
]);

/** A page as the server sends it, with the head scripts that run before paint, in the layout's order. */
function boot({ saved = {}, search = "", blockStorage = false } = {}) {
	const dom = new JSDOM('<!doctype html><html lang="en" data-style="kite"><head></head><body></body></html>', {
		runScripts: "outside-only",
		url: `https://kite.test/inbox${search}`,
	});
	for (const [key, value] of Object.entries(saved)) dom.window.localStorage.setItem(key, value);
	if (blockStorage)
		Object.defineProperty(dom.window, "localStorage", {
			get() {
				throw new Error("blocked");
			},
		});
	dom.window.eval(appearanceBootstrapScript);
	const before = dom.serialize();
	dom.window.eval(inboxDesignBootstrapScript);
	return { dom, before, html: dom.window.document.documentElement, head: dom.window.document.head };
}

const attributes = (html) => [html.getAttribute("data-inbox"), html.getAttribute("data-inbox-view")];
const preloads = (head) => [...head.querySelectorAll("link")].map((link) => link.getAttribute("href"));

test("the layout accepts exactly the two inbox designs and views", () => {
	for (const inboxDesign of ["classic", "glass"])
		assert.deepEqual(parseLayoutPatch({ layout: { inboxDesign } }), { inboxDesign });
	for (const inboxView of ["list", "lanes"])
		assert.deepEqual(parseLayoutPatch({ layout: { inboxView } }), { inboxView });
	for (const layout of [{ inboxDesign: "neon" }, { inboxView: "grid" }, { inboxDesign: true }, { inboxView: null }])
		assert.equal(parseLayoutPatch({ layout }), null, JSON.stringify(layout));
	assert.deepEqual(parseStoredLayout('{"inboxDesign":"neon","inboxView":"lanes","density":"compact"}'), {
		inboxView: "lanes",
		density: "compact",
	});
});

test("the choices survive the account and reach the browser storage the bootstrap script reads", async (t) => {
	const sqlite = new SqliteDatabase(":memory:");
	t.after(() => sqlite.db.close());
	await applyMigrations(sqlite, migrationsDir);
	sqlite.db.exec(
		"INSERT INTO users (id, email, password_hash, name, created_at) VALUES ('u', 'u@example.com', 'hash', 'U', 1)",
	);
	const db = createDb(sqlite);
	await saveLayoutPreferences(db, "u", { inboxDesign: "glass", inboxView: "lanes" });
	await saveLayoutPreferences(db, "u", { density: "compact" });
	const { layout } = await readLayoutPreferences(db, "u");
	assert.deepEqual(layout, { inboxDesign: "glass", inboxView: "lanes", density: "compact" });

	const entries = Object.fromEntries(layoutStorageEntries(layout, "u"));
	assert.equal(entries["kite-inbox-design"], "glass");
	assert.equal(entries["kite-inbox-view"], "lanes");
	assert.deepEqual(attributes(boot({ saved: entries }).html), ["glass", "lanes"]);
});

test("without the glass design the bootstrap script leaves the document exactly as it was", () => {
	for (const options of [
		{},
		{ saved: { "kite-inbox-design": "classic", "kite-inbox-view": "lanes" } },
		{ saved: { "kite-inbox-design": "neon" } },
		{ search: "?inbox=neon&view=lanes" },
		{ blockStorage: true },
	]) {
		const { dom, before } = boot(options);
		assert.equal(dom.serialize(), before, JSON.stringify(options));
	}
});

test("a stored glass design sets the attributes and preloads only the regular latin face", async () => {
	const { html, head } = boot({ saved: { "kite-inbox-design": "glass" } });
	assert.deepEqual(attributes(html), ["glass", "list"]);
	assert.deepEqual(preloads(head), [GLASS_FONT_PRELOAD]);
	const link = head.querySelector("link");
	assert.equal(link.getAttribute("as"), "font");
	assert.equal(link.getAttribute("crossorigin"), "anonymous");
	await readFile(join(root, "public", GLASS_FONT_PRELOAD));
	assert.deepEqual(attributes(boot({ saved: { "kite-inbox-design": "glass", "kite-inbox-view": "lanes" } }).html), [
		"glass",
		"lanes",
	]);
});

test("an explicit Font choice wins: Fira Sans is only preloaded where the interface uses it", () => {
	const glass = (saved) => boot({ saved: { "kite-inbox-design": "glass", ...saved } });
	for (const font of ["manrope", "geist", "inter", "system"])
		assert.deepEqual(preloads(glass({ "kite-font": font }).head), [], font);
	const textOnly = glass({ "kite-font": "opendyslexic" });
	assert.deepEqual(preloads(textOnly.head), [
		"/fonts/opendyslexic/opendyslexic-latin-400-normal.woff2",
		GLASS_FONT_PRELOAD,
	]);
	const everywhere = glass({ "kite-font": "opendyslexic", "kite-font-scope": "everywhere" });
	assert.deepEqual(preloads(everywhere.head), ["/fonts/opendyslexic/opendyslexic-latin-400-normal.woff2"]);
	assert.deepEqual(attributes(everywhere.html), ["glass", "list"]);
});

test("?inbox= chooses the design for this browser, ?view= only for this page load", () => {
	const on = boot({ search: "?inbox=glass&view=lanes" });
	assert.deepEqual(attributes(on.html), ["glass", "lanes"]);
	assert.equal(on.dom.window.localStorage.getItem("kite-inbox-design"), "glass");
	assert.equal(on.dom.window.localStorage.getItem("kite-inbox-view"), null);

	const off = boot({ saved: { "kite-inbox-design": "glass" }, search: "?inbox=classic" });
	assert.deepEqual(attributes(off.html), [null, null]);
	assert.equal(off.dom.window.localStorage.getItem("kite-inbox-design"), "classic");

	const listOnce = boot({
		saved: { "kite-inbox-design": "glass", "kite-inbox-view": "lanes" },
		search: "?view=list",
	});
	assert.deepEqual(attributes(listOnce.html), ["glass", "list"]);
	assert.equal(listOnce.dom.window.localStorage.getItem("kite-inbox-view"), "lanes");

	// A browser that stores nothing still follows the address.
	assert.deepEqual(attributes(boot({ search: "?inbox=glass", blockStorage: true }).html), ["glass", "list"]);
});

test("a layout arriving later is applied, but the address of this page load still wins", (t) => {
	const globals = ["window", "document", "localStorage"];
	const previous = globals.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
	t.after(() => {
		for (const [name, descriptor] of previous)
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
	});
	const use = (dom) => {
		for (const name of globals)
			Object.defineProperty(globalThis, name, {
				configurable: true,
				value: name === "window" ? dom.window : dom.window[name],
			});
	};

	const plain = boot();
	use(plain.dom);
	plain.dom.window.localStorage.setItem("kite-inbox-design", "glass");
	plain.dom.window.localStorage.setItem("kite-inbox-view", "lanes");
	applyStoredInboxDesign();
	assert.deepEqual(attributes(plain.html), ["glass", "lanes"]);
	plain.dom.window.localStorage.setItem("kite-inbox-design", "classic");
	applyStoredInboxDesign();
	assert.deepEqual(attributes(plain.html), [null, null]);

	const asked = boot({ search: "?inbox=glass&view=lanes" });
	use(asked.dom);
	asked.dom.window.localStorage.setItem("kite-inbox-design", "classic");
	asked.dom.window.localStorage.setItem("kite-inbox-view", "list");
	applyStoredInboxDesign();
	assert.deepEqual(attributes(asked.html), ["glass", "lanes"]);
});

test("glass.css scopes every rule to the glass design and exposes only tokens it defines", async () => {
	const css = (await readFile(join(root, "src/app/glass.css"), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
	const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((face) => face[1]);
	assert.equal(faces.length, 10, "five weights, latin and latin-ext");
	for (const face of faces) {
		assert.match(face, /font-display:\s*swap/);
		assert.match(face, /unicode-range:/);
		await readFile(join(root, "public", face.match(/url\("([^"]+)"\)/)[1]));
	}
	assert.match(
		await readFile(join(root, "public/fonts/fira-sans/LICENSE.txt"), "utf8"),
		/SIL Open Font License, Version 1\.1/,
	);

	const theme = css.match(/@theme inline\s*\{([^}]*)\}/)[1];
	const rules = css.replace(/@font-face\s*\{[^}]*\}|@theme inline\s*\{[^}]*\}/g, "").replace(/@media[^{]*\{/g, "");
	const selectors = [...rules.matchAll(/([^{}]+)\{/g)].flatMap((rule) => rule[1].split(/,\s*(?=:root)/));
	assert.ok(selectors.length >= 4);
	for (const selector of selectors) assert.match(selector.trim(), /^:root\[data-inbox="glass"\]/);

	const defined = new Set([...rules.matchAll(/(--[\w-]+)\s*:/g)].map((token) => token[1]));
	const exposed = [...theme.matchAll(/var\((--[\w-]+)\)/g)].map((token) => token[1]);
	for (const token of exposed) assert.ok(defined.has(token), `${token} is defined for the glass design`);

	const globals = await readFile(join(root, "src/app/globals.css"), "utf8");
	assert.match(globals, /@import "\.\/glass\.css";/);
	assert.match(
		css,
		/:root\[data-inbox="glass"\]:not\(\[data-font\]\),\s*:root\[data-inbox="glass"\]\[data-font="opendyslexic"\]:not\(\[data-font-scope="everywhere"\]\)\s*\{\s*--font-ui:\s*var\(--sans\);/,
	);
});
