import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * The Mac app's own files (apps/macos, docs/macos-app/PLAN.md section 5.1, its release workflow and the release
 * guide): a pull request that touches nothing else skips the web jobs in ci.yml and needs no changelog.d fragment,
 * since none of it reaches the web build or the Worker.
 */
export const MAC_APP_PATHS = [
	"apps/macos/",
	".github/workflows/macos.yml",
	".github/workflows/macos-release.yml",
	"docs/macos-release.md",
];

/**
 * Whether `file` (a path from the repository root) is the Mac app's. The web checks leave these files alone (the
 * ESLint ignores, tsconfig's exclude and scripts/quality/check.mjs), because a Mac-only pull request skips them and
 * would otherwise break them on main; macos.yml checks them instead (scripts/quality/mac-app-check.mjs).
 */
export function isMacAppPath(file) {
	return MAC_APP_PATHS.some((prefix) => file.startsWith(prefix));
}

/** Whether `files` (paths from the repository root) are all the Mac app's. No files at all counts as not. */
export function onlyMacApp(files) {
	const named = files.filter(Boolean);
	return named.length > 0 && named.every(isMacAppPath);
}

/** Whether any of `files` is the Mac app's, so macos.yml has its Rust and macOS jobs to run. */
export function touchesMacApp(files) {
	return files.some((file) => Boolean(file) && isMacAppPath(file));
}

/**
 * What the Docker image is built from and started with beyond the app's own sources: its recipe, the compose file and
 * its settings template, the config Next loads again at start, the server bundle and what runs at start (the server,
 * the migrations), the dependencies and the CI job that starts the image. A pull request that changes none of them
 * skips the "Docker image" job in ci.yml (a change to the app itself is built by the Node build job).
 */
export const DOCKER_PATHS = [
	"Dockerfile",
	"docker-compose.yml",
	".dockerignore",
	".env.docker.example",
	"next.config.ts",
	"package.json",
	"package-lock.json",
	"scripts/build-version.mjs",
	"scripts/build-server.mjs",
	"server/",
	"drizzle/",
	"src/lib/security/headers.ts",
	".github/workflows/ci.yml",
];

/** Whether any of `files` is something the Docker image is built from or started with (DOCKER_PATHS). */
export function touchesDocker(files) {
	return files.some(
		(file) =>
			Boolean(file) && DOCKER_PATHS.some((path) => file === path || (path.endsWith("/") && file.startsWith(path))),
	);
}

/**
 * The files that differ between `base` and HEAD; `git` runs a git command and returns its output. A renamed file
 * counts with both its paths, so moving a web file into apps/macos is not a Mac-only change.
 */
export function changedFiles(git, base) {
	return git("diff", "--name-only", "--no-renames", base, "HEAD").split("\n").filter(Boolean);
}

// `node scripts/changed-areas.mjs <base>` prints `web=true|false`, `mac=true|false` and `docker=true|false` (and
// appends them to GITHUB_OUTPUT when set): whether the web jobs in ci.yml, the Rust and macOS jobs in macos.yml and
// the Docker image job in ci.yml have anything to check.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const base = process.argv[2];
	if (!base || !/^[A-Za-z0-9^~][A-Za-z0-9._/^~-]*$/.test(base)) {
		console.error("Usage: changed-areas.mjs <base-ref>");
		process.exit(2);
	}
	const root = fileURLToPath(new URL("../", import.meta.url));
	const git = (...args) =>
		execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
	const files = changedFiles(git, base);
	const lines = [
		`web=${onlyMacApp(files) ? "false" : "true"}`,
		`mac=${touchesMacApp(files) ? "true" : "false"}`,
		`docker=${!onlyMacApp(files) && touchesDocker(files) ? "true" : "false"}`,
	];
	console.log(`${files.length} changed file(s); ${lines.join(", ")}`);
	if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines.map((line) => `${line}\n`).join(""));
}
