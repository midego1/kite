import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bundleModules } from "./support/modules-bundle.mjs";
import { contrast, over, parseColor, saturate } from "./support/css-color.mjs";

// Contrast of the glass inbox (src/app/glass.css), light and night, worked out from the token values: every sheet is
// composited over every part of the sky that can lie behind it, with and without the blur's saturation. Text needs
// 4.5:1 (WCAG AA); swatches, read marks, stars and flags need 3:1.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const css = (await readFile(join(root, "src/app/glass.css"), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
const { LABEL_COLORS, FOLDER_COLOR_VALUES, WARNING_TONE_CLASS, SUCCESS_TONE_CLASS, ERROR_TONE_CLASS } =
	await bundleModules("kite-glass-contrast-", [
		["LABEL_COLORS", "src/components/messages/label-colors-utils.ts"],
		["FOLDER_COLOR_VALUES", "src/lib/folders/colors.ts"],
		["WARNING_TONE_CLASS, SUCCESS_TONE_CLASS, ERROR_TONE_CLASS", "src/components/notice-styles.ts"],
	]);

/** The style rules of the stylesheet, each with the `@media` or `@supports` condition it sits in (or ""). */
function flatten(source) {
	const found = [];
	let depth = 0;
	let start = 0;
	let at = "";
	let selector = "";
	for (let i = 0; i < source.length; i++) {
		if (source[i] === "{") {
			const head = source.slice(start, i).trim();
			if (depth === 0 && /^@(media|supports)/.test(head)) at = head;
			else selector = head;
			depth++;
			start = i + 1;
		} else if (source[i] === "}") {
			depth--;
			if (selector) found.push({ at, selector, body: source.slice(start, i) });
			selector = "";
			if (depth === 0) at = "";
			start = i + 1;
		} else if (source[i] === ";" && depth === 0) start = i + 1;
	}
	return found;
}

const parsed = flatten(css.replace(/@font-face\s*\{[^}]*\}|@theme inline\s*\{[^}]*\}/g, ""));
const LIGHT = ':root[data-design="glass"]';
const NIGHT = `${LIGHT}.dark`;

/** The custom properties in force for a theme, with the phone or fallback overrides on top when asked. */
function tokens(night, at = []) {
	const values = {};
	const wanted = night ? [LIGHT, NIGHT] : [LIGHT];
	// Cascade order: the night selector outranks the light one wherever they stand.
	for (const selector of wanted)
		for (const context of ["", ...at])
			for (const rule of parsed)
				// A token block also names the scope a public page opts in with, so the selector is one of a list.
				if (
					rule.selector.split(",").some((part) => part.trim() === selector) &&
					(context ? rule.at.includes(context) : rule.at === "")
				)
					for (const [, name, value] of rule.body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) values[name] = value.trim();
	return values;
}

const THEMES = { light: false, night: true };
const PHONE = "max-width: 767px";
const OPAQUE = "prefers-reduced-transparency";

/**
 * What can lie behind a sheet: the gradient's stops, the page colour, the two soft fields in their corners and a dense
 * pixel cloud over any of the stops. The rail has no cloud behind it (tests/pixel-sky.test.mjs), so it asks for none.
 */
function backdrops(t, stops = [1, 2, 3, 4, 5, 6, 7], clouds = true) {
	const sky = (n) => parseColor(t[`--sky-${n}`]);
	const list = stops.map((n) => [`sky-${n}`, sky(n)]);
	list.push(["sky-base", parseColor(t["--sky-base"])]);
	for (const n of [1, 2, 3])
		if (stops.includes(n)) list.push([`deep over sky-${n}`, over(parseColor(t["--sky-deep"]), sky(n))]);
	for (const n of [6, 7])
		if (stops.includes(n)) list.push([`warm over sky-${n}`, over(parseColor(t["--sky-warm"]), sky(n))]);
	if (clouds) for (const n of stops) list.push([`cloud over sky-${n}`, over(parseColor(t["--cloud"]), sky(n))]);
	return list.flatMap(([name, color]) => [
		[name, color],
		[`${name}, saturated`, saturate(color, 1.6)],
	]);
}

/** Every light-ink-bearing paper: the frosted, bright and floating sheets, bare and with the fills laid on them. */
function papers(night) {
	const found = [];
	const variants = [
		["", tokens(night)],
		[" on a phone", tokens(night, [PHONE])],
		[" without transparency", tokens(night, [OPAQUE])],
	];
	for (const [variant, t] of variants)
		for (const sheet of ["--glass-list", "--glass-reader", "--glass-float"])
			for (const [behind, color] of backdrops(t)) {
				const glass = over(parseColor(t[sheet]), color);
				found.push({ name: `${sheet}${variant} over ${behind}`, color: glass });
				for (const fill of ["--chip", "--chip-hover", "--row-hover", "--row-open"])
					found.push({ name: `${fill} on ${sheet}${variant} over ${behind}`, color: over(parseColor(t[fill]), glass) });
			}
	return found;
}

function atLeast(ratio, ink, paper, label) {
	const got = contrast(ink, paper.color);
	// Negated, so a ratio that cannot be worked out (NaN, as with a missing token) fails too.
	if (!(got >= ratio)) assert.fail(`${label} on ${paper.name}: ${got.toFixed(2)}, needs ${ratio}`);
}

test("the colour arithmetic matches known WCAG ratios", () => {
	const ratio = (a, b) => Math.round(contrast(parseColor(a), { ...parseColor(b), alpha: 1 }) * 100) / 100;
	assert.equal(ratio("#000", "#fff"), 21);
	assert.equal(ratio("#777777", "#ffffff"), 4.48);
	assert.equal(ratio("oklch(1 0 0)", "oklch(0 0 0)"), 21);
	assert.equal(ratio("rgb(255 255 255 / 0)", "#123456"), 1);
	assert.throws(() => parseColor("hsl(0 0% 0%)"));
});

test("the night variant overrides every colour that has to change, and keeps the shape", () => {
	const light = tokens(false);
	const night = tokens(true);
	for (const name of ["--ink", "--ink-2", "--glass-rail", "--glass-list", "--glass-reader", "--sky-1", "--sky-7"])
		assert.notEqual(night[name], light[name], name);
	for (const name of ["--gap", "--r-pane", "--blur", "--sans", "--on-kite", "--kite-a"])
		assert.equal(night[name], light[name], name);
	// Phones and the opaque fallbacks have values of their own at night too, not the light ones.
	for (const at of [PHONE, OPAQUE])
		assert.notEqual(tokens(true, [at])["--glass-list"], tokens(false, [at])["--glass-list"], at);
	for (const night of Object.values(THEMES))
		for (const sheet of ["--glass-rail", "--glass-list", "--glass-reader"])
			assert.ok(parseColor(tokens(night, [OPAQUE])[sheet]).alpha >= 0.92, `${night} ${sheet}`);
});

for (const [theme, night] of Object.entries(THEMES)) {
	const t = tokens(night);
	const color = (name) => parseColor(t[name]);

	test(`${theme}: ink and soft ink are readable text on every sheet and fill`, () => {
		for (const paper of papers(night)) for (const ink of ["--ink", "--ink-2"]) atLeast(4.5, color(ink), paper, ink);
	});

	test(`${theme}: read marks, the accent, stars and flags stand out at 3:1`, () => {
		for (const paper of papers(night))
			for (const mark of ["--indigo", "--mark", "--star-edge", "--warn", "--series-2"])
				atLeast(3, color(mark), paper, mark);
		// A chart stacks the second series on --indigo: the two differ in lightness, not in hue alone.
		const apart = contrast(color("--indigo"), color("--series-2"));
		assert.ok(apart >= 1.25, `--series-2 against --indigo is ${apart.toFixed(2)}:1`);
	});

	test(`${theme}: every mailbox swatch stands out at 3:1 in the glass shade of its label colour`, () => {
		const share = Number.parseFloat(t["--swatch-share"]) / 100;
		const toward = color("--swatch-toward").rgb;
		const surfaces = papers(night);
		for (const label of LABEL_COLORS) {
			// color-mix(in srgb, <label> var(--swatch-share), var(--swatch-toward))
			const swatch = { rgb: parseColor(label.value).rgb.map((v, i) => v * share + toward[i] * (1 - share)), alpha: 1 };
			for (const paper of surfaces) atLeast(3, swatch, paper, `the ${label.id} swatch`);
		}
	});

	test(`${theme}: warnings, notices and selected text stay readable`, () => {
		// The floating sheet too: dialogs and the sign-in card show the same notices.
		for (const sheet of ["--glass-list", "--glass-reader", "--glass-float"])
			for (const [behind, back] of backdrops(t)) {
				const glass = over(color(sheet), back);
				const on = (wash) => ({ name: `${wash} on ${sheet} over ${behind}`, color: over(color(wash), glass) });
				atLeast(4.5, color("--warn"), on("--warn-wash"), "--warn");
				atLeast(4.5, color("--ink"), on("--warn-wash"), "--ink");
				atLeast(4.5, color("--caution"), on("--caution-wash"), "--caution");
				atLeast(4.5, color("--ink"), on("--caution-wash"), "--ink");
				atLeast(4.5, color("--ink"), on("--notice-wash"), "--ink");
				atLeast(4.5, color("--ink"), on("--selection"), "--ink");
			}
	});

	test(`${theme}: text on the smoked rail and toast, and on the kite gradient`, () => {
		// The light rail lies at the start edge, over the first half of the gradient; the night sky is dark all over.
		const behindRail = backdrops(t, night ? undefined : [1, 2, 3, 4], false).filter(
			([name]) => night || !name.startsWith("warm"),
		);
		for (const [sheet, list] of [
			["--glass-rail", behindRail],
			["--glass-toast", backdrops(t)],
		])
			for (const [behind, back] of list) {
				const paper = { name: `${sheet} over ${behind}`, color: over(color(sheet), back) };
				for (const ink of ["--on-dark", "--on-dark-2"]) atLeast(4.5, color(ink), paper, ink);
			}
		for (const stop of ["--kite-a", "--kite-b", "--kite-a-hover", "--kite-b-hover"])
			atLeast(4.5, color("--on-kite"), { name: stop, color: color(stop) }, "--on-kite");
	});
}

/** What the rail can be: the sheet at the start edge over the sky, or the drawer over the scrim over any page. */
function railPapers(night) {
	const t = tokens(night);
	// As for the toast test above: the light sky is only the first half of the gradient behind the rail.
	const behind = backdrops(t, night ? undefined : [1, 2, 3, 4], false).filter(
		([name]) => night || !name.startsWith("warm"),
	);
	const found = behind.map(([name, color]) => ({
		name: `rail over ${name}`,
		color: over(parseColor(t["--glass-rail"]), color),
	}));
	for (const page of ["#ffffff", "#000000"])
		found.push({
			name: `drawer over the scrim over ${page}`,
			color: over(parseColor(t["--glass-drawer"]), over(parseColor(t["--scrim"]), parseColor(page))),
		});
	return found;
}

/** `color-mix(in srgb, <color> <share>, <toward>)` */
function mix(color, share, toward) {
	const part = Number.parseFloat(share) / 100;
	const other = parseColor(toward).rgb;
	return { rgb: parseColor(color).rgb.map((v, i) => v * part + other[i] * (1 - part)), alpha: 1 };
}

/** The tokens the current folder's pill sets for itself. */
const PILL = Object.fromEntries(
	[
		...parsed
			.find((rule) => rule.selector.endsWith('[data-rail-ink] a[aria-current="page"]'))
			.body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g),
	].map(([, name, value]) => [name, value.trim()]),
);

for (const [theme, night] of Object.entries(THEMES)) {
	const t = tokens(night);
	const color = (name) => parseColor(t[name]);
	// The row hover is the classic `hover:bg-neutral-200/60`, with the rail's line fill as that grey.
	const hover = { ...color("--rail-line"), alpha: color("--rail-line").alpha * 0.6 };
	const filled = (fill, paper) => ({ name: `a fill on ${paper.name}`, color: over(fill, paper.color) });

	test(`${theme}: the rail's text, fills, marks and badges are readable`, () => {
		for (const paper of railPapers(night)) {
			for (const surface of [paper, filled(color("--rail-fill"), paper), filled(hover, paper)])
				for (const ink of ["--on-dark", "--on-dark-2"]) atLeast(4.5, color(ink), surface, ink);
			// The chosen mailbox's fill takes the bright ink only.
			atLeast(4.5, color("--on-dark"), filled(color("--rail-chosen"), paper), "--on-dark on the chosen fill");
			// Swatch edges, switch edges and focus rings.
			for (const surface of [paper, filled(color("--rail-chosen"), paper)])
				for (const mark of ["--rail-mark", "--on-dark"]) atLeast(3, color(mark), surface, mark);
			const pill = filled(color("--rail-pill"), paper);
			for (const ink of ["--rail-pill-ink", "--rail-pill-ink-2"]) atLeast(4.5, color(ink), pill, ink);
		}
		atLeast(
			4.5,
			color("--rail-badge-ink"),
			{ name: "--rail-accent", color: color("--rail-accent") },
			"a badge's digits",
		);
		atLeast(4.5, color("--on-dark"), { name: "--rail-solid", color: color("--rail-solid") }, "the ⋯ button");
	});

	test(`${theme}: folder icons stand out at 3:1 in their rail shade, and in the current folder's pill`, () => {
		const colors = [...FOLDER_COLOR_VALUES, ...LABEL_COLORS.map((label) => label.value)];
		for (const paper of railPapers(night))
			for (const value of colors) {
				const icon = mix(value, t["--rail-swatch-share"], t["--rail-swatch-toward"]);
				for (const surface of [paper, filled(hover, paper)]) atLeast(3, icon, surface, `a ${value} icon`);
				const pill = filled(color("--rail-pill"), paper);
				atLeast(3, mix(value, PILL["--rail-swatch-share"], PILL["--rail-swatch-toward"]), pill, `a ${value} icon`);
			}
	});

	test(`${theme}: the classic notice colours stay readable on their surface in the rail`, () => {
		// The surface is the float sheet; the notices keep the theme's own text and tint (notice-styles.ts).
		for (const tone of [WARNING_TONE_CLASS, SUCCESS_TONE_CLASS, ERROR_TONE_CLASS]) {
			const [, tint, share] = tone.match(/(?:^| )bg-\[(#[0-9a-f]{6})\]\/(\d+)/);
			const pattern = night ? /dark:text-\[(#[0-9a-f]{6})\]/ : /(?:^| )text-\[(#[0-9a-f]{6})\]/;
			const ink = parseColor(tone.match(pattern)[1]);
			for (const paper of railPapers(night)) {
				const surface = over(color("--glass-float"), paper.color);
				const card = { rgb: parseColor(tint).rgb, alpha: Number(share) / 100 };
				atLeast(4.5, ink, { name: `a notice on ${paper.name}`, color: over(card, surface) }, tone.split(" ")[0]);
			}
		}
	});
}

test("on a light surface the classic 300 grey takes the mark colour, which holds 3:1", () => {
	const sheet = parsed.find(
		(rule) => rule.selector === `:is(${LIGHT}, [data-glass-scope]) [data-glass-sheet]` && rule.body.includes("neutral"),
	);
	for (const kind of ["text", "border"])
		assert.match(sheet.body, new RegExp(`--glass-${kind}-neutral-300:\\s*var\\(--mark\\);`));
});

for (const [theme, night] of Object.entries(THEMES)) {
	const t = tokens(night);
	const color = (name) => parseColor(t[name]);

	// The kit's search field (on the list sheet) and the composer's address rows (on the floating sheet) share it.
	test(`${theme}: a focused field keeps its text and its indigo mark readable`, () => {
		for (const sheet of ["--glass-list", "--glass-float"])
			for (const [behind, back] of backdrops(t)) {
				const glass = over(color(sheet), back);
				const field = {
					name: `a focused field on ${sheet} over ${behind}`,
					color: over(color("--field-focus"), glass),
				};
				for (const ink of ["--ink", "--ink-2"]) atLeast(4.5, color(ink), field, ink);
				atLeast(3, color("--indigo"), field, "--indigo");
			}
	});
}

// glass-ui.css adds one colour of its own, the wash of a hover or the current row: the ink, mostly see-through.
const shared = (await readFile(join(root, "src/app/glass-ui.css"), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
const WASH = shared.match(/--wash:\s*color-mix\(in srgb, var\(--ink\) (\d+(?:\.\d+)?)%, transparent\);/);

for (const [theme, night] of Object.entries(THEMES)) {
	const t = tokens(night);
	const color = (name) => parseColor(t[name]);

	test(`${theme}: ink and soft ink stay readable under the wash on every sheet`, () => {
		assert.ok(WASH, "--wash is the ink mixed with transparent");
		const wash = { rgb: color("--ink").rgb, alpha: Number(WASH[1]) / 100 };
		for (const sheet of papers(night).filter((paper) => paper.name.startsWith("--glass-"))) {
			const paper = { name: `the wash on ${sheet.name}`, color: over(wash, sheet.color) };
			for (const ink of ["--ink", "--ink-2"]) atLeast(4.5, color(ink), paper, ink);
		}
	});
}

// The sign-in card is the floating sheet, nearly opaque, over the moving sky. Its links and footer are in the indigo
// and a refusal outside a notice is in the warning red (glass-auth.css).
test("the sign-in card's links, footer and error text are readable on its sheet", async () => {
	const auth = await readFile(join(root, "src/components/auth/glass-auth.css"), "utf8");
	assert.match(auth, /:is\(\.auth-card, \.auth-brand\) \{[^}]*background-color: var\(--glass-float\);/);
	assert.match(auth, /\.auth-footer \{\s*color: var\(--indigo\);/);
	assert.match(auth, /\.auth-error-text \{\s*color: var\(--warn\);/);
	for (const night of Object.values(THEMES)) {
		const t = tokens(night);
		for (const [behind, back] of backdrops(t)) {
			const paper = { name: `the sign-in card over ${behind}`, color: over(parseColor(t["--glass-float"]), back) };
			for (const ink of ["--indigo", "--warn"]) atLeast(4.5, parseColor(t[ink]), paper, ink);
		}
	}
});

// An event is a wash of its colour on the field's solid fill with the page's ink, its colour in the bar beside
// (glass-calendar.css). Every share is read from that stylesheet.
test("calendar events keep their text readable in every colour, past and hovered too", async () => {
	const calendar = (await readFile(join(root, "src/app/(calendar)/glass-calendar.css"), "utf8")).replace(
		/\/\*[\s\S]*?\*\//g,
		"",
	);
	const share = (selectorEnd) => {
		const rule = flatten(calendar).find(
			(each) => each.selector.endsWith(selectorEnd) && each.body.includes("var(--event)"),
		);
		const found = rule?.body.match(/color-mix\(in srgb, var\(--event\) (\d+)%, var\(--field-focus\)\)/);
		assert.ok(found, `the wash of ${selectorEnd}`);
		return `${found[1]}%`;
	};
	const plain = share(":is(.cal-event, .cal-chip)");
	const past = share(":is(.cal-event, .cal-chip)[data-past]");
	const hovered = share(".cal-chip:hover");
	assert.match(calendar, /\[data-past\] \{[^}]*color: var\(--ink-2\) !important;/);
	assert.match(calendar, /\.cal-event-bar \{[^}]*var\(--event\) var\(--swatch-share\), var\(--swatch-toward\)/);
	for (const night of Object.values(THEMES)) {
		const t = tokens(night);
		const color = (name) => parseColor(t[name]);
		assert.equal(color("--field-focus").alpha, 1, "the fill under an event's wash is solid");
		for (const value of FOLDER_COLOR_VALUES) {
			const wash = (part, state) => ({
				name: `a ${state} ${value} event`,
				color: mix(value, part, t["--field-focus"]),
			});
			for (const surface of [wash(plain, "coming"), wash(hovered, "hovered")]) {
				atLeast(4.5, color("--ink"), surface, "--ink");
				atLeast(3, mix(value, t["--swatch-share"], t["--swatch-toward"]), surface, "its bar");
			}
			atLeast(4.5, color("--ink-2"), wash(past, "past"), "--ink-2");
		}
		// Today's date and the time on a dragged event: the sheet's colour on the indigo.
		const indigo = { name: "--indigo", color: color("--indigo") };
		atLeast(4.5, color("--glass-float"), indigo, "--glass-float");
	}
});

// A second definition elsewhere wins or loses by import order, and none of the checks above would see it.
test("no other glass stylesheet redefines a token of glass.css", async () => {
	const defined = new Set(Object.keys(tokens(true)));
	const sheets = (await readdir(join(root, "src"), { recursive: true })).filter((file) =>
		/(^|[\\/])glass-[\w-]+\.css$/.test(file),
	);
	for (const name of ["glass-ui.css", "glass-shell.css", "glass-lanes.css"])
		assert.ok(sheets.includes(join("app", name)), name);
	for (const sheet of sheets) {
		const source = (await readFile(join(root, "src", sheet), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
		for (const rule of flatten(source)) {
			if (!rule.selector.split(",").some((part) => [LIGHT, NIGHT].includes(part.trim()))) continue;
			for (const [, name] of rule.body.matchAll(/(--[\w-]+)\s*:/g))
				assert.ok(!defined.has(name), `${sheet} redefines ${name}`);
		}
	}
});

// The switches and checkboxes of glass-ui.css: indigo when on, with the knob or tick in the field's focus fill; the off
// switch is a hairline track edged by the mark colour, which holds 3:1 on every sheet (above), as does the indigo.
for (const [theme, night] of Object.entries(THEMES)) {
	const t = tokens(night);
	const color = (name) => parseColor(t[name]);

	test(`${theme}: a switch's knob and a checkbox's tick stand out at 3:1, on and off`, () => {
		atLeast(3, color("--field-focus"), { name: "--indigo", color: color("--indigo") }, "the knob and tick");
		// A dialog or menu is the float sheet; a page is a list or reader sheet, with or without the card's fill.
		for (const paper of papers(night)) {
			const track = { name: `the off track on ${paper.name}`, color: over(color("--hair-strong"), paper.color) };
			atLeast(3, color(night ? "--ink" : "--field-focus"), track, "the off knob");
		}
	});
}

// Settings' own blocks (glass-settings.css): warning words straight on a page or dialog, and the import jobs' states.
const settingsCss = (await readFile(join(root, "src/components/settings/glass-settings.css"), "utf8")).replace(
	/\/\*[\s\S]*?\*\//g,
	"",
);

for (const [theme, night] of Object.entries(THEMES)) {
	const t = tokens(night);
	const color = (name) => parseColor(t[name]);
	const own = (name) => {
		const found = flatten(settingsCss)
			.filter((rule) => night || !rule.selector.includes(".dark"))
			.flatMap((rule) => [...rule.body.matchAll(new RegExp(`${name}:\\s*([^;]+);`, "g"))]);
		assert.ok(found.length, name);
		return parseColor(found.at(-1)[1].trim());
	};

	test(`${theme}: Settings' warnings and import states stay readable`, () => {
		// A Settings page is the panel's reading sheet and its dialogs float; the mail list's row fills never occur.
		const settingsPapers = papers(night).filter(
			(paper) => /--glass-(reader|float)/.test(paper.name) && !paper.name.startsWith("--row-"),
		);
		assert.ok(settingsPapers.length);
		for (const paper of settingsPapers) {
			for (const ink of ["--warn", "--caution"]) atLeast(4.5, color(ink), paper, ink);
			const on = (name, fill) => ({ name: `${name} on ${paper.name}`, color: over(fill, paper.color) });
			atLeast(4.5, own("--settings-ok"), on("the done wash", own("--settings-ok-wash")), "done");
			atLeast(4.5, color("--warn"), on("--warn-wash", color("--warn-wash")), "failed");
			atLeast(4.5, color("--caution"), on("--caution-wash", color("--caution-wash")), "paused");
			const track = on("the progress track", color("--hair"));
			for (const fill of [color("--indigo"), own("--settings-ok"), color("--warn")])
				atLeast(3, fill, track, "the progress fill");
		}
		// Import jobs are on the page's reading sheet, never in a dialog; the cards' fills are added here.
		for (const paper of settingsPapers.filter((each) => each.name.startsWith("--glass-reader"))) {
			// The deepest words on an import page are in a job's folder list: a chip fill for the import card and one for the
			// job's card in it. The list adds none of its own, which would drop the night red to 4.2:1.
			assert.match(settingsCss, /\.ui-card \.ui-list\s*\{\s*background-color:\s*transparent;/);
			const nested = over(color("--chip"), over(color("--chip"), paper.color));
			const folder = { name: `a job's folder list on ${paper.name}`, color: nested };
			for (const ink of ["--warn", "--ink-2"]) atLeast(4.5, color(ink), folder, ink);
			// A job's state pill sits on that same card.
			const pill = (name, fill) => ({ name: `${name} on a job's card on ${paper.name}`, color: over(fill, nested) });
			atLeast(4.5, own("--settings-ok"), pill("the done wash", own("--settings-ok-wash")), "done");
			atLeast(4.5, color("--warn"), pill("--warn-wash", color("--warn-wash")), "failed");
			atLeast(4.5, color("--caution"), pill("--caution-wash", color("--caution-wash")), "paused");
		}
	});
}

// The mailbox tabs (glass-tabs.css) and Side by side's lanes and strip (glass-lanes.css) have fills of their own.
const [tabsCss, lanesCss] = await Promise.all(
	["glass-tabs.css", "glass-lanes.css"].map(async (name) =>
		(await readFile(join(root, "src/app", name), "utf8")).replace(/\/\*[\s\S]*?\*\//g, ""),
	),
);

for (const [theme, night] of Object.entries(THEMES)) {
	const t = tokens(night);
	const color = (name) => parseColor(t[name]);
	/** A value one of the two stylesheets sets on the root for this theme. */
	const own = (name) => {
		const rule = flatten(tabsCss).find(
			(each) => each.at === "" && each.selector === (night ? NIGHT : LIGHT) && each.body.includes(`${name}:`),
		);
		return parseColor(rule.body.match(new RegExp(`${name}:\\s*([^;]+);`))[1]);
	};

	test(`${theme}: a dark mailbox tab keeps its name, count and swatch readable, hovered too`, () => {
		const [, share] = tabsCss.match(/\.glass-tab \{[^}]*--swatch-share: (\d+)%;\s*--swatch-toward: #fff;/);
		for (const name of ["--tabs-fill", "--tabs-fill-hover"]) {
			const fill = own(name);
			assert.equal(fill.alpha, 1, "solid, so the list under the bar never shows through");
			for (const ink of ["--on-dark", "--on-dark-2"]) atLeast(4.5, color(ink), { name, color: fill }, ink);
			for (const label of LABEL_COLORS)
				atLeast(3, mix(label.value, share, "#fff"), { name, color: fill }, `the ${label.id} swatch`);
		}
	});

	test(`${theme}: Side by side's strip is readable over any part of the sky`, () => {
		assert.match(lanesCss, /\.glass-lanes-strip\[data-glass-sheet\] \{\s*--sheet-fill: var\(--glass-drawer\);/);
		for (const [behind, back] of backdrops(t)) {
			const strip = { name: `the strip over ${behind}`, color: over(color("--glass-drawer"), back) };
			const pressed = { name: `a fill on ${strip.name}`, color: over(color("--rail-fill"), strip.color) };
			for (const paper of [strip, pressed])
				for (const ink of ["--on-dark", "--on-dark-2"]) atLeast(4.5, color(ink), paper, ink);
			atLeast(4.5, color("--on-dark"), { name: "a field", color: over(color("--rail-chosen"), strip.color) }, "typing");
		}
	});
}

// At night the list under its tabs and each lane are a shade lighter than the other sheets.
test("night: the lighter list and lanes keep text, marks and swatches readable", () => {
	const t = tokens(true);
	const fills = [tabsCss, lanesCss].flatMap((source) =>
		[...source.matchAll(/--sheet-fill: (oklch\([^)]+\));/g)].map(([, value]) => parseColor(value)),
	);
	assert.ok(fills.length >= 3);
	const toward = t["--swatch-toward"];
	for (const fill of fills)
		for (const [behind, back] of backdrops(t)) {
			const glass = over(fill, back);
			const papers = [{ name: `a night list over ${behind}`, color: glass }];
			for (const wash of ["--chip", "--chip-hover", "--row-hover", "--row-open"])
				papers.push({ name: `${wash} on a night list over ${behind}`, color: over(parseColor(t[wash]), glass) });
			for (const paper of papers) {
				for (const ink of ["--ink", "--ink-2"]) atLeast(4.5, parseColor(t[ink]), paper, ink);
				for (const mark of ["--indigo", "--mark", "--star-edge", "--warn"])
					atLeast(3, parseColor(t[mark]), paper, mark);
				for (const label of LABEL_COLORS)
					atLeast(3, mix(label.value, t["--swatch-share"], toward), paper, `the ${label.id} swatch`);
			}
		}
});

test("the strip's More panel is solid and keeps the rail's inks readable", async () => {
	const shell = await readFile(join(root, "src/app/glass-shell.css"), "utf8");
	const fills = [...shell.matchAll(/--rail-flyout: ([^;]+);/g)].map(([, value]) => parseColor(value));
	assert.equal(fills.length, 2);
	fills.forEach((fill, index) => {
		assert.equal(fill.alpha, 1);
		const t = tokens(index === 1);
		const chosen = over(parseColor(t["--rail-chosen"]), fill);
		for (const ink of ["--on-dark", "--on-dark-2"])
			atLeast(4.5, parseColor(t[ink]), { name: "More", color: fill }, ink);
		atLeast(4.5, parseColor(t["--on-dark"]), { name: "a chosen item in More", color: chosen }, "--on-dark");
	});
});

// The assistant and Money Watch draw accents as small text: each is its token mixed towards the ink, on the sheets,
// their fills, the wash behind a chip and the accent's own notice wash. The assistant's remap is in glass-reader.css,
// because the command center draws with it on every mail folder.
for (const [area, sheet] of [
	["assistant", "glass-reader.css"],
	["finance", "glass-finance.css"],
])
	test(`${area}: the accents hold 4.5:1 as text`, async () => {
		const source = await readFile(join(root, "src/app", sheet), "utf8");
		const mixes = [...source.matchAll(/--area-(\w+): color-mix\(in oklab, var\((--\w+)\) (\d+)%, var\(--ink\)\);/g)];
		assert.equal(mixes.length, 3);
		const lab = (value) => {
			const [l, c, h] = value
				.match(/^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/)
				.slice(1)
				.map(Number);
			return [l, c * Math.cos((h * Math.PI) / 180), c * Math.sin((h * Math.PI) / 180)];
		};
		for (const night of Object.values(THEMES)) {
			const t = tokens(night);
			const wash = { ...parseColor(t["--ink"]), alpha: 0.07 };
			for (const [, name, token, percent] of mixes) {
				const share = Number(percent) / 100;
				const ink = lab(t["--ink"]);
				const [l, a, b] = lab(t[token]).map((v, i) => v * share + ink[i] * (1 - share));
				const hue = ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
				const accent = parseColor(`oklch(${l} ${Math.hypot(a, b)} ${hue})`);
				for (const paper of papers(night)) {
					atLeast(4.5, accent, paper, name);
					atLeast(4.5, accent, { name: `wash on ${paper.name}`, color: over(wash, paper.color) }, name);
					if (name === "accent") continue;
					const own = over(parseColor(t[`--${name}-wash`]), paper.color);
					atLeast(4.5, accent, { name: `--${name}-wash on ${paper.name}`, color: own }, name);
				}
			}
		}
	});

// Two fills of their own: the assistant's bubble for what you wrote, and Money Watch's Paid chip, whose emerald is
// redefined at night. Each is read from the stylesheet and laid over every sheet and fill it can stand on.
test("the assistant's own bubble and the night Paid chip keep their text readable", async () => {
	const read = (name) => readFile(join(root, "src/app", name), "utf8");
	const bubble = (await read("glass-assistant.css")).match(
		/\.agent-bubble-own \{\s*background-color: color-mix\(in srgb, var\((--[\w-]+)\) (\d+)%, transparent\);/,
	);
	assert.ok(bubble, "the bubble's tint is a token mixed with transparent");
	for (const night of Object.values(THEMES)) {
		const t = tokens(night);
		const tint = { rgb: parseColor(t[bubble[1]]).rgb, alpha: Number(bubble[2]) / 100 };
		for (const paper of papers(night))
			atLeast(
				4.5,
				parseColor(t["--ink"]),
				{ name: `the bubble on ${paper.name}`, color: over(tint, paper.color) },
				"--ink",
			);
	}

	const finance = await read("glass-finance.css");
	const block = finance.match(/\.dark \[data-area="finance"\] \{([^}]*)\}/);
	assert.ok(block, "the night emerald block");
	const emerald = Object.fromEntries(
		[...block[1].matchAll(/--color-emerald-(\d+):\s*([^;]+);/g)].map(([, step, value]) => [step, parseColor(value)]),
	);
	assert.deepEqual(Object.keys(emerald), ["50", "200", "800"]);
	for (const paper of papers(true))
		atLeast(
			4.5,
			emerald["800"],
			{ name: `the Paid chip on ${paper.name}`, color: over(emerald["50"], paper.color) },
			"Paid",
		);
});
