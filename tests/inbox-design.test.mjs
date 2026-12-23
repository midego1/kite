import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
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
	isMailViewPath,
	isAppPath,
	readInboxDesignChoice,
	chooseInboxView,
	oneMailboxLeavesLanes,
	appearanceBootstrapScript,
	themeBootstrapScript,
	skyMoves,
	watchSkyActivity,
	SKY_IDLE_MS,
	SKY_SCROLL_QUIET_MS,
} = await bundleModules("kite-inbox-design-", [
	["SqliteDatabase", "server/runtime/sqlite-database.ts"],
	["applyMigrations", "server/runtime/migrate.ts"],
	["createDb", "src/db/index.ts"],
	["readLayoutPreferences, saveLayoutPreferences", "src/lib/preferences/layout.ts"],
	["parseLayoutPatch, parseStoredLayout", "src/lib/preferences/layout-utils.ts"],
	["layoutStorageEntries", "src/components/layout-preferences-utils.ts"],
	[
		"applyStoredInboxDesign, inboxDesignBootstrapScript, GLASS_FONT_PRELOAD, isMailViewPath, isAppPath, readInboxDesignChoice, chooseInboxView, oneMailboxLeavesLanes",
		"src/components/inbox-design-utils.ts",
	],
	["appearanceBootstrapScript", "src/components/appearance-preferences.ts"],
	["themeBootstrapScript", "src/components/theme-utils.ts"],
	["skyMoves, watchSkyActivity, SKY_IDLE_MS, SKY_SCROLL_QUIET_MS", "src/components/glass/sky-motion-utils.ts"],
]);

/** A page as the server sends it, with the head scripts that run before paint, in the layout's order. */
function boot({ saved = {}, search = "", path = "/inbox", blockStorage = false } = {}) {
	const dom = new JSDOM('<!doctype html><html lang="en" data-style="kite"><head></head><body></body></html>', {
		runScripts: "outside-only",
		url: `https://kite.test${path}${search}`,
	});
	for (const [key, value] of Object.entries(saved)) dom.window.localStorage.setItem(key, value);
	if (blockStorage)
		Object.defineProperty(dom.window, "localStorage", {
			get() {
				throw new Error("blocked");
			},
		});
	dom.window.matchMedia = () => ({ matches: false });
	dom.window.eval(themeBootstrapScript);
	dom.window.eval(appearanceBootstrapScript);
	const before = dom.serialize();
	dom.window.eval(inboxDesignBootstrapScript);
	return { dom, before, html: dom.window.document.documentElement, head: dom.window.document.head };
}

const attributes = (html) => [html.getAttribute("data-inbox"), html.getAttribute("data-inbox-view")];
const design = (html) => html.getAttribute("data-design");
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
		...["/", "/d/token", "/book/x", "/c/x", "/loginx", "/oauthx"].map((path) => ({
			saved: { "kite-inbox-design": "glass" },
			path,
		})),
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
	const plain = boot();
	bindDocument(t, plain.dom);
	plain.dom.window.localStorage.setItem("kite-inbox-design", "glass");
	plain.dom.window.localStorage.setItem("kite-inbox-view", "lanes");
	applyStoredInboxDesign();
	assert.deepEqual(attributes(plain.html), ["glass", "lanes"]);
	plain.dom.window.localStorage.setItem("kite-inbox-design", "classic");
	applyStoredInboxDesign();
	assert.deepEqual(attributes(plain.html), [null, null]);
});

test("the address of this page load wins over a layout arriving later", (t) => {
	const asked = boot({ search: "?inbox=glass&view=lanes" });
	bindDocument(t, asked.dom);
	asked.dom.window.localStorage.setItem("kite-inbox-design", "classic");
	asked.dom.window.localStorage.setItem("kite-inbox-view", "list");
	applyStoredInboxDesign();
	assert.deepEqual(attributes(asked.html), ["glass", "lanes"]);
});

test("the view switch replaces what the address asked for and is stored for this browser", (t) => {
	const asked = boot({ saved: { "kite-inbox-design": "glass" }, search: "?view=lanes" });
	bindDocument(t, asked.dom);
	chooseInboxView("list");
	applyStoredInboxDesign();
	assert.deepEqual(attributes(asked.html), ["glass", "list"]);
	assert.equal(asked.dom.window.localStorage.getItem("kite-inbox-view"), "list");
	chooseInboxView("lanes");
	applyStoredInboxDesign();
	assert.deepEqual(attributes(asked.html), ["glass", "lanes"]);
});

test("choosing one mailbox leaves Side by side, also from a page without data-inbox-view", (t) => {
	// A user folder is a mail view that always shows a list; Settings carries no inbox attributes at all.
	for (const path of ["/inbox", "/folders/abc", "/settings/account"]) {
		const stored = boot({ saved: { "kite-inbox-design": "glass", "kite-inbox-view": "lanes" }, path });
		bindDocument(t, stored.dom);
		assert.equal(oneMailboxLeavesLanes(), true, path);
		chooseInboxView("list");
		assert.equal(oneMailboxLeavesLanes(), false, path);
	}
	// `?view=lanes` counts for this page load.
	bindDocument(t, boot({ saved: { "kite-inbox-design": "glass" }, search: "?view=lanes" }).dom);
	assert.equal(oneMailboxLeavesLanes(), true);
	// The classic design keeps whatever view is stored for the day the glass design is chosen again.
	bindDocument(t, boot({ saved: { "kite-inbox-view": "lanes" } }).dom);
	assert.equal(oneMailboxLeavesLanes(), false);
});

test("the mail list's design is for the mail views only", () => {
	for (const path of ["/inbox", "/inbox/abc", "/starred", "/snoozed", "/sent", "/drafts", "/drafts/abc", "/archived"])
		assert.equal(isMailViewPath(path), true, path);
	for (const path of ["/spam", "/trash", "/folders/abc", "/folders/abc/def"]) assert.equal(isMailViewPath(path), true);
	for (const path of ["/", "/settings", "/admin", "/calendar", "/drive", "/finance", "/for-you", "/screener"])
		assert.equal(isMailViewPath(path), false, path);
	for (const path of ["/d/token", "/book/x", "/c/x", "/login", "/inboxes", "/spamfilter", "/compose", "/rules"])
		assert.equal(isMailViewPath(path), false, path);

	// The other signed-in pages are glass too, without the mail list's own attributes.
	for (const path of ["/settings", "/calendar", "/drive/settings", "/accounts/abc"]) {
		const { html, head, dom } = boot({ search: "?inbox=glass", path });
		assert.equal(design(html), "glass", path);
		assert.deepEqual(attributes(html), [null, null], path);
		assert.deepEqual(preloads(head), [GLASS_FONT_PRELOAD], path);
		assert.equal(html.classList.contains("dark"), true, path);
		assert.equal(dom.window.localStorage.getItem("kite-inbox-design"), "glass", path);
	}
	// A public page has no design preference; the choice is still remembered.
	for (const path of ["/d/token", "/book/x"]) {
		const { html, head, dom } = boot({ search: "?inbox=glass", path });
		assert.equal(design(html), null, path);
		assert.deepEqual(attributes(html), [null, null], path);
		assert.deepEqual(preloads(head), [], path);
		assert.equal(dom.window.localStorage.getItem("kite-inbox-design"), "glass", path);
	}
});

test("every signed-in route is an app page, and no public one is", async () => {
	// Every route group but the sign-in pages sits in the app frame, so a new route must be added to `APP_PATH`.
	const groups = (await readdir(join(root, "src/app"), { withFileTypes: true }))
		.filter((entry) => entry.isDirectory() && /^\(.+\)$/.test(entry.name) && entry.name !== "(auth)")
		.map((entry) => entry.name);
	assert.ok(groups.includes("(dashboard)") && groups.includes("(settings)"), groups.join(" "));
	for (const group of groups)
		for (const entry of await readdir(join(root, "src/app", group), { withFileTypes: true }))
			if (entry.isDirectory()) assert.equal(isAppPath(`/${entry.name}`), true, `${group} /${entry.name}`);
	const publicRoutes = ["book", "c", "d"].map((name) => `/${name}/x`);
	for (const entry of await readdir(join(root, "src/app/(auth)"), { withFileTypes: true }))
		if (entry.isDirectory()) publicRoutes.push(`/${entry.name}`);
	for (const path of ["/", "/inboxes", "/settingsx", ...publicRoutes]) assert.equal(isAppPath(path), false, path);
});

test("the glass design follows the theme, and the bootstrap script leaves the theme to the theme script", () => {
	for (const [theme, dark] of [
		["dark", true],
		["light", false],
		[undefined, true],
	]) {
		const saved = { "kite-inbox-design": "glass", ...(theme ? { "kite-theme": theme } : {}) };
		const { html } = boot({ saved });
		assert.deepEqual(
			[html.getAttribute("data-inbox"), html.classList.contains("dark"), html.classList.contains("light")],
			["glass", dark, !dark],
			String(theme),
		);
	}
});

/** Runs the client's helpers against a jsdom page. */
function bindDocument(t, dom) {
	const globals = ["window", "document", "localStorage"];
	const previous = globals.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
	t.after(() => {
		for (const [name, descriptor] of previous)
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else delete globalThis[name];
	});
	for (const name of globals)
		Object.defineProperty(globalThis, name, {
			configurable: true,
			value: name === "window" ? dom.window : dom.window[name],
		});
}

test("the sign-in pages are glass only in a browser that has the design chosen, and never carry the list's", (t) => {
	for (const path of [
		"/login",
		"/setup",
		"/setup/onboarding",
		"/forgot-password",
		"/reset-password",
		"/oauth/authorize",
	]) {
		const chosen = boot({ saved: { "kite-inbox-design": "glass", "kite-inbox-view": "lanes" }, path });
		assert.equal(design(chosen.html), "glass", path);
		assert.deepEqual(attributes(chosen.html), [null, null], path);
		assert.deepEqual(preloads(chosen.head), [GLASS_FONT_PRELOAD], path);
		for (const saved of [{}, { "kite-inbox-design": "classic" }]) {
			const { dom, before, html } = boot({ saved, path });
			assert.equal(dom.serialize(), before, path);
			bindDocument(t, dom);
			applyStoredInboxDesign(path);
			assert.equal(design(html), null, path);
		}
	}
});

for (const theme of ["dark", "light"])
	test(`navigating in and out of the mail views turns the list's design on and off and leaves the ${theme} theme`, (t) => {
		const { dom, html } = boot({ saved: { "kite-inbox-design": "glass", "kite-theme": theme }, path: "/settings" });
		bindDocument(t, dom);
		const classes = html.className;
		applyStoredInboxDesign("/inbox");
		assert.deepEqual(attributes(html), ["glass", "list"]);
		assert.equal(html.className, classes);
		applyStoredInboxDesign("/settings");
		assert.deepEqual(attributes(html), [null, null]);
		assert.equal(design(html), "glass");
		assert.equal(html.className, classes);
		applyStoredInboxDesign("/d/token");
		assert.equal(design(html), null);
		assert.equal(readInboxDesignChoice(), "glass");
		applyStoredInboxDesign("/login");
		assert.equal(design(html), "glass");
		assert.deepEqual(attributes(html), [null, null]);
	});

test("the sky moves on a desktop by default, holds still on phones and for saved data, and never under reduced motion", () => {
	const still = { preference: "auto", phone: false, saveData: false, reducedMotion: false };
	assert.equal(skyMoves(still), true);
	assert.equal(skyMoves({ ...still, phone: true }), false);
	assert.equal(skyMoves({ ...still, saveData: true }), false);
	assert.equal(skyMoves({ ...still, preference: "off" }), false);
	assert.equal(skyMoves({ ...still, preference: "on", phone: true, saveData: true }), true);
	for (const preference of ["auto", "on", "off"])
		assert.equal(skyMoves({ ...still, preference, reducedMotion: true }), false, preference);
});

/** A window, document and clock for `watchSkyActivity`, with timers that run when the clock is advanced. */
function skyHost() {
	let time = 0;
	const timers = new Map();
	let nextTimer = 1;
	const listeners = new Map();
	const listen = {
		addEventListener: (type, listener) => listeners.set(type, listener),
		removeEventListener: (type) => listeners.delete(type),
	};
	const document = { ...listen, visibilityState: "visible" };
	const host = {
		now: () => time,
		document,
		window: {
			...listen,
			setTimeout: (callback, delay) => {
				timers.set(nextTimer, { callback, at: time + delay });
				return nextTimer++;
			},
			clearTimeout: (id) => timers.delete(id),
		},
	};
	const advance = (ms) => {
		const end = time + ms;
		for (;;) {
			const due = [...timers].find(([, timer]) => timer.at <= end);
			if (!due) break;
			timers.delete(due[0]);
			time = due[1].at;
			due[1].callback();
		}
		time = end;
	};
	return { host, document, listeners, timers, advance };
}

test("the sky pauses in a hidden tab and after a minute without input", () => {
	const { host, document, listeners, timers, advance } = skyHost();
	const seen = [];
	const stop = watchSkyActivity(host, (paused) => seen.push(paused));
	assert.equal(SKY_IDLE_MS, 60_000);
	advance(59_000);
	listeners.get("pointermove")();
	advance(59_000);
	assert.deepEqual(seen, [false], "input in the last minute keeps it moving");
	advance(1_000);
	assert.deepEqual(seen, [false, true]);
	listeners.get("keydown")();
	assert.deepEqual(seen, [false, true, false]);

	document.visibilityState = "hidden";
	listeners.get("visibilitychange")();
	assert.deepEqual(seen, [false, true, false, true], "a hidden tab pauses at once");
	listeners.get("scroll")();
	assert.equal(seen.length, 4, "nothing resumes it while hidden");
	document.visibilityState = "visible";
	listeners.get("visibilitychange")();
	advance(SKY_SCROLL_QUIET_MS - 1);
	assert.equal(seen.length, 4, "shown again straight after a scroll, it waits the quiet period out");
	advance(1);
	assert.deepEqual(seen, [false, true, false, true, false]);

	advance(60_000);
	assert.equal(seen.at(-1), true);
	stop();
	assert.equal(listeners.size, 0);
	assert.equal(timers.size, 0);

	// Reduced motion on and off again replaces the watcher: the new one clears the pause the old one left.
	const restarted = [];
	const stopAgain = watchSkyActivity(host, (paused) => restarted.push(paused));
	assert.deepEqual(restarted, [false]);
	stopAgain();
});

test("the sky holds still from a scroll until the scrolling has been quiet for a moment", () => {
	const { host, document, listeners, timers, advance } = skyHost();
	const seen = [];
	const stop = watchSkyActivity(host, (paused) => seen.push(paused));
	assert.equal(SKY_SCROLL_QUIET_MS, 1_200);
	for (const type of ["scroll", "wheel", "touchmove"]) {
		listeners.get(type)();
		assert.equal(seen.at(-1), true, `${type} holds it at once`);
		advance(SKY_SCROLL_QUIET_MS - 1);
		assert.equal(seen.at(-1), true);
		advance(1);
		assert.equal(seen.at(-1), false, `${type}: it drifts again after the quiet`);
	}
	assert.equal(seen.length, 7);

	// A long scroll stays one pause, and a pointer moving meanwhile does not end it.
	for (let step = 0; step < 10; step++) {
		listeners.get("scroll")();
		listeners.get("pointermove")();
		advance(500);
		assert.equal(timers.size, 1);
	}
	assert.deepEqual(seen.slice(7), [true]);
	advance(700);
	assert.deepEqual(seen.slice(7), [true, false]);

	// A tab hidden during a scroll stays paused when the quiet period ends.
	listeners.get("scroll")();
	document.visibilityState = "hidden";
	listeners.get("visibilitychange")();
	advance(SKY_SCROLL_QUIET_MS);
	assert.equal(seen.at(-1), true);
	document.visibilityState = "visible";
	listeners.get("visibilitychange")();
	assert.equal(seen.at(-1), false);

	// The idle minute counts from the last scroll.
	listeners.get("scroll")();
	advance(59_999);
	assert.equal(seen.at(-1), false);
	advance(1);
	assert.equal(seen.at(-1), true);
	stop();
	assert.equal(listeners.size, 0);
	assert.equal(timers.size, 0);
});

const SCOPED =
	/^(:is\(:root\[data-design="glass"\], \[data-glass-scope\]\)|:root\[data-design="glass"\]|:root\.dark \[data-glass-scope\]|:root\[dir="rtl"\] \[data-glass-scope\]|\[data-glass-scope\])/;

/** A selector list, split at the commas that are not inside parentheses, with its whitespace made plain. */
function splitSelectors(list) {
	const parts = [""];
	let depth = 0;
	for (const character of list) {
		if (character === "(") depth += 1;
		if (character === ")") depth -= 1;
		if (character === "," && depth === 0) parts.push("");
		else parts[parts.length - 1] += character;
	}
	return parts.map((selector) => selector.replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").trim());
}

test("glass.css scopes every rule to the glass design and exposes only tokens it defines", async () => {
	const css = (await readFile(join(root, "src/app/glass.css"), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
	const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((face) => face[1]);
	for (const face of faces) assert.match(face, /unicode-range:/);
	const shipped = faces.filter((face) => face.includes("url("));
	assert.equal(shipped.length, 10, "five weights, latin and latin-ext");
	for (const face of shipped) {
		assert.match(face, /font-display:\s*swap/);
		await readFile(join(root, "public", face.match(/url\("([^"]+)"\)/)[1]));
	}
	// Everything else is a system font sized like Fira, for the moment before Fira arrives; --sans names each one.
	const fallbacks = faces.filter((face) => !face.includes("url("));
	assert.equal(fallbacks.length, 6, "three system fonts, regular and bold");
	const sans = css.match(/--sans:([^;]*);/)[1];
	for (const face of fallbacks) {
		assert.match(face, /src:\s*local\(/);
		for (const override of ["size-adjust", "ascent-override", "descent-override", "line-gap-override"])
			assert.match(face, new RegExp(`${override}:`));
		const family = face.match(/font-family:\s*"([^"]+)"/)[1];
		assert.ok(sans.indexOf(`"${family}"`) > 0 && sans.indexOf(`"${family}"`) < sans.indexOf("system-ui"), family);
	}
	assert.match(
		await readFile(join(root, "public/fonts/fira-sans/LICENSE.txt"), "utf8"),
		/SIL Open Font License, Version 1\.1/,
	);

	const theme = css.match(/@theme inline\s*\{([^}]*)\}/)[1];
	// Keyframes cannot be scoped, so their names carry the prefix instead.
	const keyframes = /@keyframes\s+([\w-]+)\s*\{(?:[^{}]*\{[^}]*\})*\s*\}/g;
	const names = [...css.matchAll(keyframes)].map((frame) => frame[1]);
	for (const name of names) assert.match(name, /^glass-/);
	const rules = css
		.replace(/@font-face\s*\{[^}]*\}|@theme inline\s*\{[^}]*\}/g, "")
		.replace(keyframes, "")
		.replace(/@(?:media|supports)[^{]*\{/g, "");
	// Rules apply to the glass mail views, and the tokens, sky and sheets also to a public page that opts in with
	// `data-glass-scope`. Nothing else, so the classic design never sees them.
	const blocks = [...rules.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, list, body]) => [splitSelectors(list), body]);
	assert.ok(blocks.length >= 4);
	for (const selector of blocks.flatMap(([list]) => list)) assert.match(selector, SCOPED);
	// A public page gets the same values as the mail views: every block of tokens for the design names both.
	for (const [list, body] of blocks) {
		if (!/(^|;)\s*--[\w-]+\s*:/.test(body)) continue;
		if (list.includes(':root[data-design="glass"]')) assert.ok(list.includes("[data-glass-scope]"), list.join(", "));
		if (list.includes(':root[data-design="glass"].dark'))
			assert.ok(list.includes(":root.dark [data-glass-scope]"), list.join(", "));
	}

	const defined = new Set([...rules.matchAll(/(--[\w-]+)\s*:/g)].map((token) => token[1]));
	const exposed = [...theme.matchAll(/var\((--[\w-]+)\)/g)].map((token) => token[1]);
	for (const token of exposed) assert.ok(defined.has(token), `${token} is defined for the glass design`);
	// No Tailwind name that could be taken for one of the classic design's.
	for (const [, kind, name] of theme.matchAll(/--(color|radius|spacing|font)-([\w-]+)\s*:/g))
		assert.match(name, /^glass-/, `--${kind}-${name}`);

	const globals = await readFile(join(root, "src/app/globals.css"), "utf8");
	assert.match(globals, /@import "\.\/glass\.css";/);

	// The second block reroutes only the text and border utilities of the classic greys, falling back to the classic
	// colour, so fills (tracks, skeletons, dots) never change and neither does anything outside a sheet.
	const reroute = [...css.matchAll(/@theme inline\s*\{([^}]*)\}/g)][1][1];
	const entries = [...reroute.matchAll(/(--[\w-]+):\s*([^;]+);/g)];
	assert.equal(entries.length, 6);
	for (const [, name, value] of entries) {
		const [, kind, shade] = name.match(/^--(text|border)-color-neutral-([345]00)$/);
		assert.equal(value, `var(--glass-${kind}-neutral-${shade}, var(--color-neutral-${shade}))`);
		assert.ok(defined.has(`--glass-${kind}-neutral-${shade}`));
	}
	// The palette itself is remapped for the rail's content only, which is drawn for dark glass.
	for (const [, selector, body] of rules.matchAll(/([^{}]+)\{([^{}]*)\}/g))
		if (/--color-[\w-]+\s*:/.test(body)) assert.match(selector, /\[data-rail-ink\]/, "no palette-wide remap");

	// Reduced motion stills the sheets only (the sky's canvas draws one frame by itself): spinners and skeletons keep
	// moving.
	const reduced = css.match(/@media \(prefers-reduced-motion: reduce\)\s*\{([^{}]*)\{/)[1];
	assert.deepEqual(
		splitSelectors(reduced).map((selector) => selector.replace(SCOPED, "").trim()),
		["[data-glass-sheet]", "[data-glass-sheet]::before"],
	);
	assert.match(
		css,
		/:root\[data-design="glass"\]:not\(\[data-font\]\),\s*:root\[data-design="glass"\]\[data-font="opendyslexic"\]:not\(\[data-font-scope="everywhere"\]\)\s*\{\s*--font-ui:\s*var\(--sans\);/,
	);
});

// The glass stylesheets that belong to no one area. Every other `glass-<area>.css` is an area's own.
const SHARED_SHEETS = ["glass", "glass-kit", "glass-list", "glass-reader", "glass-lanes", "glass-compose", "glass-ui"]
	.concat("glass-shell", "glass-tabs")
	.map((name) => `${name}.css`);
// Of those, the ones for every glass page. glass-kit.css holds plain classes, glass.css has its own test above, and the
// mail list, reader and lanes key on the mail views' own attribute.
const APP_WIDE_SHEETS = ["glass-compose.css", "glass-ui.css", "glass-shell.css"];

// The areas, and where each one's root marker is set. A new area is added here with its root.
const AREA_ROOTS = {
	settings: ["src/components/settings/section-layout.tsx"],
	admin: ["src/components/settings/section-layout.tsx"],
	calendar: ["src/app/(calendar)/layout.tsx", "src/app/(booking)/layout.tsx"],
	assistant: ["for-you", "kite-activity", "agent"].map((route) => `src/app/(dashboard)/${route}/layout.tsx`),
	finance: ["src/app/(finance)/layout.tsx"],
	drive: ["src/components/drive/drive-nav.tsx"],
	auth: ["src/components/auth/auth-shell.tsx"],
};

/** The selectors of a stylesheet's style rules. */
function selectorsOf(source) {
	const css = source
		.replace(/\/\*[\s\S]*?\*\//g, "")
		.replace(/@keyframes\s+glass-[\w-]+\s*\{(?:[^{}]*\{[^}]*\})*\s*\}/g, "")
		.replace(/@(?:media|supports|container)[^{]*\{/g, "");
	return [...css.matchAll(/([^{}]+)\{[^{}]*\}/g)].flatMap(([, list]) => splitSelectors(list));
}

/**
 * What a selector of `glass-<area>.css` looks like: the app-wide switch on the root, then the area's own root, and
 * nothing beside that root (`+`, `~`), which would be outside the area again.
 */
const areaSelector = (area) =>
	new RegExp(`^:root[^\\s>+~]*\\[data-design="glass"\\][^\\s>+~]* \\[data-area="${area}"\\](?![^\\s>+~]*\\s*[+~])`);

const glassSheets = async () =>
	(await readdir(join(root, "src"), { recursive: true })).filter((file) =>
		/^glass(-[\w-]+)?\.css$/.test(file.split(/[\\/]/).at(-1)),
	);

test("the shared glass stylesheets for every page apply only in the glass design", async () => {
	for (const file of APP_WIDE_SHEETS)
		for (const selector of selectorsOf(await readFile(join(root, "src/app", file), "utf8")))
			assert.match(selector, /^:root(\.dark)?\[data-design="glass"\]/, `${file}: ${selector}`);
});

// A stylesheet an area imports stays in the document after a client navigation, so only the area's root marker keeps
// its rules off the other pages (a `.ui-card` rule for Settings would otherwise restyle Admin once Settings was seen).
test("each area's glass stylesheet applies only inside its area's root, in the glass design", async () => {
	const globals = await readFile(join(root, "src/app/globals.css"), "utf8");
	for (const file of await glassSheets()) {
		const name = file.split(/[\\/]/).at(-1);
		if (SHARED_SHEETS.includes(name)) continue;
		const area = name.slice("glass-".length, -".css".length);
		assert.ok(Object.hasOwn(AREA_ROOTS, area), `${file}: "${area}" is not an area with a root marker`);
		assert.ok(!globals.includes(name), `${file} is for its area to import, not globals.css`);
		for (const selector of selectorsOf(await readFile(join(root, "src", file), "utf8")))
			assert.match(selector, areaSelector(area), `${file}: ${selector}`);
	}
});

test("the area rule takes only selectors that stay inside the area", () => {
	const rule = areaSelector("settings");
	const start = ':root[data-design="glass"]';
	for (const selector of [
		`${start} [data-area="settings"] .ui-card`,
		`${start}.dark [data-area="settings"] > .panel-header`,
		`:root.dark[data-design="glass"][data-design] [data-area="settings"] .a + .b`,
		`${start} [data-area="settings"].my-dialog .ui-field`,
	])
		assert.match(selector, rule);
	for (const selector of [
		`${start} .ui-card`,
		`${start} .section-panel [data-area="settings"]`,
		`${start} [data-area="admin"] .ui-card`,
		`${start}[data-area="settings"] .ui-card`,
		`[data-area="settings"] .ui-card`,
		`:root [data-area="settings"] .ui-card`,
		`${start} [data-area="settings"] ~ .ui-card`,
		`${start} [data-area="settings"]+.ui-card`,
	])
		assert.doesNotMatch(selector, rule);
});

test("every area's root carries its marker", async () => {
	for (const [area, files] of Object.entries(AREA_ROOTS))
		for (const file of files) {
			const source = await readFile(join(root, file), "utf8");
			// Settings and Admin share one layout, which marks whichever of the two it draws.
			const marker = file.endsWith("section-layout.tsx") ? "data-area={mode}" : `data-area="${area}"`;
			assert.ok(source.includes(marker), `${file} sets ${marker}`);
		}
});
