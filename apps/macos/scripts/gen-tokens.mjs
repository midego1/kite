#!/usr/bin/env node
// Writes apps/macos/crates/kite-glass/src/tokens.rs from the web app's glass tokens (src/app/glass.css) and its
// mailbox label colours (src/components/messages/label-colors-utils.ts), so the app and the web never drift apart
// (docs/macos-app/PLAN.md, section 3.2). Run it after changing either:
//
//   node apps/macos/scripts/gen-tokens.mjs           write tokens.rs
//   node apps/macos/scripts/gen-tokens.mjs --check   exit 1 when tokens.rs is not what glass.css gives
//
// tests/macos-tokens.test.mjs runs the same comparison with the web's unit tests, so a web pull request that changes
// a token without regenerating tokens.rs fails there.
//
// Colours become sRGB `0xRRGGBBAA` (oklch converted with the same code as tests/glass-contrast.test.mjs), lengths
// become pixels at 16px to the rem. Four palettes: light and night, each also with the fills the web uses under
// "Reduce transparency". Node built-ins only.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseColor } from "../../../tests/support/css-color.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");
const SOURCE = join(root, "src/app/glass.css");
const LABELS = join(root, "src/components/messages/label-colors-utils.ts");
/** The generated file. */
export const TARGET = join(root, "apps/macos/crates/kite-glass/src/tokens.rs");

const LIGHT = ':root[data-design="glass"]';
const NIGHT = `${LIGHT}.dark`;
const OPAQUE = "prefers-reduced-transparency: reduce";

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

/** The custom properties a selector sets, in source order, outside any condition or inside `at`. */
function declarations(rules, selector, at = "") {
	const values = new Map();
	for (const rule of rules)
		if (
			rule.selector.split(",").some((part) => part.trim() === selector) &&
			(at ? rule.at.includes(at) : rule.at === "")
		)
			for (const [, name, value] of rule.body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g))
				values.set(name, value.replace(/\s+/g, " ").trim());
	return values;
}

const field = (name) => name.slice(2).replace(/-/g, "_");

/** A colour token as `0xRRGGBBAA`, or null when the value is not a plain colour. */
function colour(value) {
	// The lit edges are `inset 0 1px 0 <colour>` (the clear sheet adds a glow after a comma): keep the line's colour.
	const lit = value.match(/^inset 0 1px 0 ([^,]+?)(?:,.*)?$/);
	let parsed;
	try {
		parsed = parseColor(lit ? lit[1] : value);
	} catch {
		return null;
	}
	const byte = (v) => Math.round(Math.min(1, Math.max(0, v)) * 255);
	const hex = [...parsed.rgb, parsed.alpha].map((v) => byte(v).toString(16).padStart(2, "0")).join("");
	return `0x${hex}`;
}

/** A length token in pixels, or null. */
function length(value) {
	const match = value.match(/^(-?[\d.]+)(rem|px)$/);
	if (!match) return null;
	return Number(match[1]) * (match[2] === "rem" ? 16 : 1);
}

/** A unitless number or a percentage (as a share of one), or null. */
function number(value) {
	const match = value.match(/^(-?[\d.]+)(%?)$/);
	if (!match) return null;
	return Number(match[1]) / (match[2] ? 100 : 1);
}

function float(value) {
	const text = String(Number(value.toFixed(4)));
	return text.includes(".") ? text : `${text}.0`;
}

/** The label palette's `{ id, value }` entries, in order. */
function labelColours(source) {
	const block = source.match(/export const LABEL_COLORS[^=]*=\s*\[([\s\S]*?)\];/);
	if (!block) throw new Error("label-colors-utils.ts no longer has LABEL_COLORS where this script looks for it");
	const entries = [...block[1].matchAll(/id:\s*"([\w-]+)"[^}]*value:\s*"(#[0-9a-fA-F]{6})"/g)];
	if (!entries.length) throw new Error("LABEL_COLORS has no entries this script can read");
	return entries.map(([, id, value]) => [id, colour(value)]);
}

export function generate(css, labels) {
	const rules = flatten(css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/@font-face\s*\{[^}]*\}/g, ""));
	const light = declarations(rules, LIGHT);
	const night = new Map([...light, ...declarations(rules, NIGHT)]);
	const lightOpaque = new Map([...light, ...declarations(rules, LIGHT, OPAQUE)]);
	const nightOpaque = new Map([...night, ...declarations(rules, LIGHT, OPAQUE), ...declarations(rules, NIGHT, OPAQUE)]);

	const colours = [...light].filter(([, value]) => colour(value) !== null).map(([name]) => name);
	const lengths = [...light].filter(([, value]) => length(value) !== null).map(([name]) => name);
	const numbers = [...light].filter(([, value]) => number(value) !== null).map(([name]) => name);
	if (!colours.includes("--glass-rail") || !lengths.includes("--r-pane")) {
		throw new Error("glass.css no longer has the glass tokens where this script looks for them");
	}

	// The sky's stop positions, in order: `var(--sky-1) 0%, var(--sky-2) 20%, ...`.
	const sky = [...(light.get("--sky-gradient") ?? "").matchAll(/var\(--sky-(\d)\)\s+([\d.]+)%/g)].map(
		([, index, at]) => [Number(index), Number(at) / 100],
	);
	if (sky.length !== 7 || sky.some(([index], i) => index !== i + 1)) {
		throw new Error("--sky-gradient no longer lists --sky-1 to --sky-7 with positions");
	}
	const skyAngle = number((light.get("--sky-angle") ?? "").replace(/deg$/, ""));

	const palette = (name, values, doc) => {
		const lines = colours.map((token) => {
			const value = colour(values.get(token));
			if (value === null) throw new Error(`${token} is not a colour in ${name}: ${values.get(token)}`);
			return `\t${field(token)}: Color(${value}),`;
		});
		return `/// ${doc}\npub const ${name}: Palette = Palette {\n${lines.join("\n")}\n};\n`;
	};

	const source = relative(root, SOURCE);
	return `// @generated by apps/macos/scripts/gen-tokens.mjs from ${source} and
// ${relative(root, LABELS)}. Do not edit: change those and run \`node apps/macos/scripts/gen-tokens.mjs\`.
// CI fails when this file is out of date.

use crate::color::Color;

/// Every colour token of the glass design, by its CSS name (\`--glass-rail\` is \`glass_rail\`). The lit edges
/// (\`--lit\`, \`--lit-rail\`, ...) are the colour of their 1px top line.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Palette {
${colours.map((token) => `\t/// \`${token}: ${light.get(token).replace(/`/g, "")}\`\n\tpub ${field(token)}: Color,`).join("\n")}
}

${palette("LIGHT", light, "The light theme.")}
${palette("NIGHT", night, "The night theme (`.dark`).")}
${palette("LIGHT_OPAQUE", lightOpaque, "The light theme with Reduce transparency: near-opaque sheets.")}
${palette("NIGHT_OPAQUE", nightOpaque, "The night theme with Reduce transparency.")}
/// The colours a mailbox can be marked with (\`LABEL_COLORS\` in label-colors-utils.ts), by id, before the swatch
/// mix.
pub const LABEL_COLORS: [(&str, Color); ${labels.length}] = [
${labels.map(([id, value]) => `\t("${id}", Color(${value})),`).join("\n")}
];

/// Where \`--sky-gradient\` puts \`--sky-1\` to \`--sky-7\`, as shares of its length.
pub const SKY_STOP_POSITIONS: [f32; 7] = [${sky.map(([, at]) => float(at)).join(", ")}];

/// \`--sky-angle\`, in degrees (CSS: 0 points up, clockwise).
pub const SKY_ANGLE_DEG: f32 = ${float(skyAngle)};

/// Shapes and spacing, in pixels (16px to the rem), from the desktop values.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Metrics {
${lengths.map((token) => `\t/// \`${token}: ${light.get(token)}\`\n\tpub ${field(token)}: f32,`).join("\n")}
}

pub const METRICS: Metrics = Metrics {
${lengths.map((token) => `\t${field(token)}: ${float(length(light.get(token)))},`).join("\n")}
};

/// Plain numbers and shares (percentages as a share of one).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Numbers {
${numbers.map((token) => `\t/// \`${token}: ${light.get(token)}\`\n\tpub ${field(token)}: f32,`).join("\n")}
}

/// The light theme's numbers.
pub const LIGHT_NUMBERS: Numbers = Numbers {
${numbers.map((token) => `\t${field(token)}: ${float(number(light.get(token)))},`).join("\n")}
};

/// The night theme's numbers.
pub const NIGHT_NUMBERS: Numbers = Numbers {
${numbers.map((token) => `\t${field(token)}: ${float(number(night.get(token)))},`).join("\n")}
};
`;
}

/** What tokens.rs should hold for the web's current glass.css and LABEL_COLORS. */
export function expectedTokens() {
	return generate(readFileSync(SOURCE, "utf8"), labelColours(readFileSync(LABELS, "utf8")));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	const check = process.argv.includes("--check");
	const output = expectedTokens();
	if (check) {
		let current = "";
		try {
			current = readFileSync(TARGET, "utf8");
		} catch {
			// Missing counts as out of date.
		}
		if (current !== output) {
			console.error(
				`${relative(root, TARGET)} is out of date with the web tokens. Run: node apps/macos/scripts/gen-tokens.mjs`,
			);
			process.exit(1);
		}
		console.log(`${relative(root, TARGET)} matches the web tokens.`);
	} else {
		writeFileSync(TARGET, output);
		console.log(`Wrote ${relative(root, TARGET)}.`);
	}
}
