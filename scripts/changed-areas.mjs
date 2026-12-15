import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * The Mac app's own files (apps/macos, docs/macos-app/PLAN.md section 5.1): a pull request that touches nothing else
 * skips the web jobs in ci.yml and needs no changelog.d fragment, since none of it reaches the web build or the Worker.
 */
export const MAC_APP_PATHS = ["apps/macos/", ".github/workflows/macos.yml"];

/** Whether `files` (paths from the repository root) are all the Mac app's. No files at all counts as not. */
export function onlyMacApp(files) {
	const named = files.filter(Boolean);
	return named.length > 0 && named.every((file) => MAC_APP_PATHS.some((prefix) => file.startsWith(prefix)));
}

/**
 * The files that differ between `base` and HEAD; `git` runs a git command and returns its output. A renamed file
 * counts with both its paths, so moving a web file into apps/macos is not a Mac-only change.
 */
export function changedFiles(git, base) {
	return git("diff", "--name-only", "--no-renames", base, "HEAD").split("\n").filter(Boolean);
}

// `node scripts/changed-areas.mjs <base>` prints `web=true` or `web=false` (and appends it to GITHUB_OUTPUT when set):
// whether the web jobs in ci.yml have anything to check.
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
	const line = `web=${onlyMacApp(files) ? "false" : "true"}`;
	console.log(`${files.length} changed file(s); ${line}`);
	if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${line}\n`);
}
