import { spawnSync } from "node:child_process";

// Records and encodes the README's films: `npm run demo:record` the tour, `npm run demo:clips` every clip in light and
// dark, and `npm run demo:clips -- undo-send` only the named ones. The demo data is the same on every new server, so a
// clip recorded alone matches the others.
const [what, ...names] = process.argv.slice(2);

function run(command, args) {
	const { status } = spawnSync(command, args, { stdio: "inherit", env: { ...process.env, KITE_RECORD_DEMO: "1" } });
	if (status !== 0) process.exit(status ?? 1);
}

const file = what === "tour" ? "demo" : "clips";
const only = names.length ? ["--grep", `(${names.join("|")}) \\(`] : [];
run("npx", [
	"playwright",
	"test",
	"-c",
	"playwright.screenshots.config.ts",
	`scripts/screenshots/${file}.capture.ts`,
	...only,
]);
const recordings = names.flatMap((name) => ["light", "dark"].map((theme) => `clip-${name}-${theme}`));
run("node", ["scripts/screenshots/encode-demo.mjs", what, ...recordings]);
