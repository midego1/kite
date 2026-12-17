import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { touchesDocker } from "../scripts/changed-areas.mjs";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");

test("touchesDocker is true for what the image is built from or started with", () => {
	assert.equal(touchesDocker(["Dockerfile"]), true);
	assert.equal(touchesDocker(["src/app/page.tsx", "server/runtime/env.ts"]), true);
	assert.equal(touchesDocker(["next.config.ts"]), true);
	assert.equal(touchesDocker(["drizzle/migrations/0121_example.sql"]), true);
	assert.equal(touchesDocker(["src/app/page.tsx", "docs/self-hosting.md"]), false);
	assert.equal(touchesDocker(["apps/macos/server/main.rs", "deploy/server/x.ts"]), false);
	assert.equal(touchesDocker(["", "Dockerfile.dev"]), false);
	assert.equal(touchesDocker([]), false);
});

// The runtime stage copies selected paths from the build stage, and `next start` loads next.config.ts again, so
// nothing next.config.ts imports at the top may be a file that stage leaves out (#554: scripts/build-version.mjs).
test("next.config.ts imports no build script at its top, because the runtime image has none", () => {
	const config = read("next.config.ts");
	const topLevelImports = [...config.matchAll(/^import .* from "(.+)";$/gm)].map((match) => match[1]);
	const dockerfile = read("Dockerfile");
	for (const specifier of topLevelImports.filter((name) => name.startsWith("."))) {
		const copied = dockerfile.includes(`${specifier.replace(/^\.\//, "")}.ts`);
		assert.ok(copied, `next.config.ts imports ${specifier}, which the Dockerfile's runtime stage does not copy`);
	}
	assert.doesNotMatch(config, /^import .*build-version/m);
});

test(".env.docker.example is committed, which docker-compose.yml and the install guide rely on", () => {
	const ignored = spawnSync("git", ["check-ignore", "-q", ".env.docker.example"], { cwd: fileURLToPath(root) });
	assert.equal(ignored.status, 1, ".env.docker.example is ignored by Git");
	assert.match(read("docker-compose.yml"), /env_file:\s*\.env\.docker\b/);
	assert.match(read("docs/self-hosting.md"), /cp \.env\.docker\.example \.env\.docker/);
	assert.match(read("README.md"), /cp \.env\.docker\.example \.env\.docker/);
});

test(".env.docker.example holds no active setting, so a copy starts Kite with its defaults", () => {
	const active = read(".env.docker.example")
		.split("\n")
		.filter((line) => line.trim() !== "" && !line.startsWith("#"));
	assert.deepEqual(active, []);
});

/** Every name the Node server reads from its environment: `optional("NAME")` and `process.env.NAME` under server/. */
function namesTheServerReads() {
	const names = new Set();
	const files = readdirSync(new URL("server/", root), { recursive: true, withFileTypes: true });
	for (const file of files.filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))) {
		const text = readFileSync(join(file.parentPath, file.name), "utf8");
		for (const match of text.matchAll(
			/\boptional\("([A-Z][A-Z0-9_]+)"\)|process\.env\.([A-Z][A-Z0-9_]+)|process\.env\["([A-Z][A-Z0-9_]+)"\]/g,
		)) {
			names.add(match[1] ?? match[2] ?? match[3]);
		}
	}
	return names;
}

// Read by Node itself (not by Kite's code), and still meant for the container.
const READ_BY_NODE = new Set(["NODE_EXTRA_CA_CERTS"]);

test("every setting in .env.docker.example is one the Node server reads", () => {
	const example = read(".env.docker.example");
	const names = [...example.matchAll(/^# ([A-Z][A-Z0-9_]+)=/gm)].map((match) => match[1]);
	assert.ok(names.length > 20);
	const read_ = namesTheServerReads();
	for (const name of names) {
		assert.ok(read_.has(name) || READ_BY_NODE.has(name), `${name} is in the example but server/ never reads it`);
	}
});

test(".env.docker.example lists the documented container settings", () => {
	const example = read(".env.docker.example");
	const listed = new Set([...example.matchAll(/^# ([A-Z][A-Z0-9_]+)=/gm)].map((match) => match[1]));
	const table = read("docs/self-hosting.md").split("## Configuration reference")[1].split("\n## ")[0];
	const documented = [...table.matchAll(/^\| ((?:`[A-Z][A-Z0-9_]+`(?:, )?)+) \|/gm)].flatMap((match) =>
		[...match[1].matchAll(/`([A-Z][A-Z0-9_]+)`/g)].map((name) => name[1]),
	);
	assert.ok(documented.length > 30);
	// DATA_DIR is fixed at /data by the image.
	for (const name of documented.filter((name) => name !== "DATA_DIR")) {
		assert.ok(listed.has(name), `${name} is in the configuration reference but not in .env.docker.example`);
	}
});

test("the secrets in .env.docker.example have no value, so none can be copied from the repository", () => {
	const example = read(".env.docker.example");
	for (const name of ["SETUP_TOKEN", "APP_ENCRYPTION_KEY", "INBOUND_WEBHOOK_SECRET"]) {
		assert.match(example, new RegExp(`^# ${name}=$`, "m"), `${name} has a value in the example`);
	}
	// Nothing set by default that the Node server ignores (migrations apply at every start, server/index.ts).
	assert.doesNotMatch(example, /^# AUTO_APPLY_MIGRATIONS=/m);
});
