// The tests Playwright lists, as e2e-shard-utils.mjs's collectTests returns them.
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { collectTests } from "./e2e-shard-utils.mjs";

const run = promisify(execFile);
export const PLAYWRIGHT = path.join(
	"node_modules",
	".bin",
	process.platform === "win32" ? "playwright.cmd" : "playwright",
);

export async function listTests(extraArgs = []) {
	const { stdout } = await run(PLAYWRIGHT, ["test", "--list", "--reporter=json", ...extraArgs], {
		maxBuffer: 64 * 1024 * 1024,
	});
	return collectTests(JSON.parse(stdout));
}
