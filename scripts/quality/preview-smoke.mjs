// Loads the built app in a browser: `npm run build`, then this script.
//
// The E2E suite runs on the dev server, where the client is served module by module and the chunk grouping of
// scripts/client-chunk-groups.mjs is off. Grouped chunks are the kind of change that only fails at run time (the
// order in which chunks evaluate), and every merge to main deploys the build. So this starts `vite preview` on the
// build with a throwaway database holding one signed-in account, opens /login and /inbox, and fails on a console
// error, a page error, a file of the build that did not load, a page that did not come up, or a cold /inbox that
// asks for far more script files than the grouping gives it.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { chromium } from "@playwright/test";

const root = path.resolve(import.meta.dirname, "..", "..");
const PERSIST_DIR = ".wrangler/preview-smoke";
const PORT = Number(process.env.PREVIEW_SMOKE_PORT ?? 3290);
const BASE = `http://localhost:${PORT}`;
/** A cold /inbox loads about 15 script files; without the grouping it was about 250. */
const MAX_INBOX_SCRIPTS = 40;

function log(message) {
	console.log(`preview-smoke: ${message}`);
}

/** The local D1 file wrangler created under the persist directory. */
function databaseFile(directory) {
	const files = [];
	const walk = (current) => {
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.name.endsWith(".sqlite")) files.push(full);
		}
	};
	walk(directory);
	// The database itself, not wrangler's small metadata file beside it.
	return files.sort((a, b) => statSync(b).size - statSync(a).size)[0];
}

/** One admin with a domain, a mailbox and a session, written straight to the database; returns the session token. */
function seedAccount(file) {
	const db = new Database(file);
	const now = Math.floor(Date.now() / 1000);
	const token = `sess_${randomBytes(18).toString("hex")}`;
	db.prepare(
		"INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES (?, ?, ?, ?, 'admin', 1, ?)",
	).run("usr_smoke", "smoke@example.com", "not-a-usable-password-hash", "Smoke", now);
	db.prepare("INSERT INTO domains (id, user_id, hostname, zone_id, created_at) VALUES (?, ?, ?, 'manual', ?)").run(
		"dom_smoke",
		"usr_smoke",
		"example.com",
		now,
	);
	db.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES (?, ?, ?, ?, ?)").run(
		"mbx_smoke",
		"usr_smoke",
		"dom_smoke",
		"smoke",
		now,
	);
	db.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)").run(
		"ses_smoke",
		"usr_smoke",
		createHash("sha256").update(token).digest("hex"),
		now + 3600,
		now,
	);
	db.close();
	return token;
}

async function waitForServer(server) {
	for (let attempt = 0; attempt < 120; attempt += 1) {
		if (server.exitCode !== null) throw new Error(`vite preview exited with code ${server.exitCode}`);
		try {
			const response = await fetch(`${BASE}/login`);
			if (response.ok) return;
		} catch {
			// Not listening yet.
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	throw new Error("vite preview did not answer within a minute");
}

/** Opens `route` in a new context and returns what went wrong, with the build's script files it asked for. */
async function loadPage(browser, route, { cookie, ready }) {
	const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
	if (cookie) await context.addCookies([{ name: "ep_session", value: cookie, url: BASE }]);
	const page = await context.newPage();
	const problems = [];
	const scripts = new Set();
	page.on("console", (message) => {
		if (message.type() !== "error") return;
		// An API answer such as the signed-out session check's 401 is logged as a failed resource; that is the app
		// working. A file of the build that fails is caught from its response below.
		const source = message.location().url;
		if (source && new URL(source, BASE).pathname.startsWith("/api/")) return;
		problems.push(`console error: ${message.text()}`);
	});
	page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
	page.on("requestfailed", (request) => {
		const { pathname } = new URL(request.url());
		if (pathname.startsWith("/_next/")) problems.push(`failed to load ${pathname}: ${request.failure()?.errorText}`);
	});
	page.on("response", (response) => {
		const { pathname } = new URL(response.url());
		if (!pathname.startsWith("/_next/")) return;
		if (response.status() >= 400) problems.push(`${response.status()} for ${pathname}`);
		else if (pathname.endsWith(".js")) scripts.add(pathname);
	});
	try {
		await page.goto(`${BASE}${route}`);
		await ready(page);
		await page.waitForLoadState("networkidle");
	} catch (error) {
		problems.push(`${route} did not come up: ${error instanceof Error ? error.message.split("\n")[0] : error}`);
	}
	await context.close();
	return { problems, scripts: scripts.size };
}

if (!existsSync(path.join(root, "dist/client")) || !existsSync(path.join(root, "dist/server"))) {
	console.error("preview-smoke: no build in dist/; run `npm run build` first.");
	process.exit(1);
}

rmSync(path.join(root, PERSIST_DIR), { recursive: true, force: true });
execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "DB", "--local", "--persist-to", PERSIST_DIR], {
	cwd: root,
	stdio: ["ignore", "ignore", "inherit"],
	env: { ...process.env, CI: "1" },
});
const token = seedAccount(databaseFile(path.join(root, PERSIST_DIR)));
log("database migrated and one account written");

const server = spawn("npx", ["vite", "preview", "--port", String(PORT), "--strictPort"], {
	cwd: root,
	stdio: ["ignore", "ignore", "inherit"],
	env: { ...process.env, KITE_PERSIST_DIR: PERSIST_DIR, KITE_NO_INSPECTOR: "1" },
	// Its own process group, so the workerd it starts ends with it.
	detached: true,
});
let failed = false;
let browser = null;
try {
	await waitForServer(server);
	log(`vite preview answers on ${BASE}`);
	browser = await chromium.launch();
	const pages = [
		{
			route: "/login",
			ready: (page) => page.locator('input[type="password"]').first().waitFor({ timeout: 30_000 }),
		},
		{
			route: "/inbox",
			cookie: token,
			ready: (page) =>
				page.getByRole("button", { name: "Compose new email", exact: true }).waitFor({ timeout: 30_000 }),
			maxScripts: MAX_INBOX_SCRIPTS,
		},
	];
	for (const { route, maxScripts, ...options } of pages) {
		const { problems, scripts } = await loadPage(browser, route, options);
		if (maxScripts && scripts > maxScripts) {
			problems.push(`${scripts} script files, more than ${maxScripts}: the chunk grouping is not in effect`);
		}
		log(`${route}: ${scripts} script files, ${problems.length ? "FAILED" : "ok"}`);
		for (const problem of problems) console.error(`  ${problem}`);
		if (problems.length) failed = true;
	}
} catch (error) {
	console.error(`preview-smoke: ${error instanceof Error ? error.message : error}`);
	failed = true;
} finally {
	await browser?.close();
	try {
		process.kill(-server.pid, "SIGTERM");
	} catch {
		// Already gone.
	}
	rmSync(path.join(root, PERSIST_DIR), { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
