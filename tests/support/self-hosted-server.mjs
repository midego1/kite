import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { build } from "esbuild";
import { WebSocket } from "ws";
import { makeBundleDirectory } from "./bundle-directory.mjs";

// The self-hosted server (server/index.ts) in a process of its own. Only Next's pages are left out: every address
// answers 204, `/announce` tells the user's live connections about new mail, as a delivery does, and an address with
// `/fail` in it fails, `/fail-halfway` after its answer began.

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const bundleDirectory = makeBundleDirectory("kite-self-hosted-server-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));
const serverFile = join(bundleDirectory, "server.mjs");
const nextStub = `export default () => ({
	prepare: async () => {},
	getRequestHandler: () => async (request, response) => {
		if (request.url === "/announce")
			await globalThis.__kiteNodeEnv.REALTIME.getByName("user-1").fetch("http://hub/notify", {
				method: "POST",
				body: JSON.stringify({ type: "new_message" }),
			});
		if (request.url.includes("/fail")) {
			response.setHeader("Content-Length", "1000");
			response.setHeader("Set-Cookie", "page=1");
			if (request.url === "/fail-halfway") await new Promise((resolve) => response.write("half", resolve));
			throw new Error("The page failed");
		}
		response.writeHead(204).end();
	},
});`;
await build({
	entryPoints: [join(root, "server/index.ts")],
	outfile: serverFile,
	bundle: true,
	// No source map: a bundle of the whole server stays out of the coverage of files it only carries (`bundleModules`).
	sourcemap: false,
	absWorkingDir: root,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: {
		"next/headers": "next/headers.js",
		"next/server": "next/server.js",
		"cloudflare:workers": "./server/runtime/cloudflare-workers.ts",
	},
	define: { "process.env.KITE_RUNTIME": '"node"' },
	plugins: [
		{
			name: "next-stub",
			setup(builder) {
				builder.onResolve({ filter: /^next$/ }, () => ({ path: "next", namespace: "stub" }));
				builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: nextStub }));
			},
		},
	],
	logLevel: "silent",
});

export const SESSION = "live-connection-test-session";

async function freePort() {
	const probe = createServer().listen(0, "127.0.0.1");
	await once(probe, "listening");
	const { port } = probe.address();
	probe.close();
	return port;
}

/**
 * Starts the server on a free port, and stops it when the test is over, also one that never got as far as listening.
 * Undefined when something else took that port in the meantime.
 */
async function launch(t, dataDir, sockets) {
	const port = await freePort();
	const child = spawn(process.execPath, [serverFile], {
		cwd: root,
		env: {
			PATH: process.env.PATH,
			NODE_ENV: "production",
			DATA_DIR: dataDir,
			HOST: "127.0.0.1",
			PORT: String(port),
			SMTP_INBOUND_PORT: "0",
			KITE_TELEMETRY: "0",
			SETUP_TOKEN: "live-connection-test",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	const ended = once(child, "exit");
	t.after(async () => {
		// The server waits for open connections before it stops.
		for (const socket of sockets) socket.terminate();
		child.kill("SIGTERM");
		const force = setTimeout(() => child.kill("SIGKILL"), 7_000);
		await ended;
		clearTimeout(force);
	});
	const output = { text: "" };
	for (const stream of [child.stdout, child.stderr]) stream.on("data", (data) => (output.text += data));
	while (!output.text.includes("Kite listening")) {
		const stopped = child.exitCode !== null || child.signalCode !== null;
		if (stopped && output.text.includes("EADDRINUSE")) return undefined;
		assert.ok(!stopped, output.text);
		await sleep(50);
	}
	return { child, output, port };
}

/** The server on a database of its own with one signed-in account, until the test is over. */
export async function startServer(t) {
	const dataDir = mkdtempSync(join(bundleDirectory, "data-"));
	const sockets = [];
	const launched = (await launch(t, dataDir, sockets)) ?? (await launch(t, dataDir, sockets));
	assert.ok(launched, "no free port");
	const { child, output, port } = launched;
	const database = new Database(
		join(
			dataDir,
			readdirSync(dataDir).find((name) => /\.(db|sqlite3?)$/.test(name)),
		),
	);
	t.after(() => database.close());
	const now = Math.floor(Date.now() / 1000);
	database.exec(
		"INSERT INTO users (id, email, password_hash, name, created_at) VALUES ('user-1', 'owner@example.com', 'hash', 'Owner', 1)",
	);
	database
		.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('s-1', 'user-1', ?, ?, ?)")
		.run(createHash("sha256").update(SESSION).digest("hex"), now + 3600, now);

	const origin = `http://127.0.0.1:${port}`;
	const open = async (cookie = `ep_session=${SESSION}`) => {
		const socket = new WebSocket(`${origin.replace("http", "ws")}/api/realtime`, {
			headers: { Cookie: cookie, Origin: origin },
		});
		sockets.push(socket);
		await once(socket, "open");
		return socket;
	};
	return { child, database, open, origin, output, port };
}
