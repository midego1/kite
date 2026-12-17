import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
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

test("every setting in .env.docker.example is one the server or the app reads", () => {
	const example = read(".env.docker.example");
	const names = [...example.matchAll(/^# ([A-Z][A-Z0-9_]+)=/gm)].map((match) => match[1]);
	assert.ok(names.length > 20);
	const docs = read("docs/self-hosting.md") + read("docs/providers.md") + read("docs/deployment.md");
	for (const name of names) assert.ok(docs.includes(name), `${name} is in no documentation page`);
});
