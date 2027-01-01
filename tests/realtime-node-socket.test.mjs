import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { WebSocket, WebSocketServer } from "ws";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";

// Live updates of the self-hosted server over real `ws` sockets, as server/index.ts hands them to the registry, and
// the versions of the packages that have been replaced because of a security fix.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bundleDirectory = makeBundleDirectory("kite-realtime-node-socket-");
after(() => rmSync(bundleDirectory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { RealtimeHubRegistry } from "./server/runtime/realtime.ts";
			export { authorizeRealtimeConnect } from "./src/lib/realtime/connect.ts";
			export { createSession } from "./src/lib/auth/session.ts";
		`,
		resolveDir: root,
		sourcefile: "realtime-node-socket-entry.ts",
	},
	outfile: join(bundleDirectory, "entry.mjs"),
	bundle: true,
	sourcemap: "inline",
	absWorkingDir: root,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: {
		"next/headers": "next/headers.js",
		"next/server": "next/server.js",
		"cloudflare:workers": join(root, "server/runtime/cloudflare-workers.ts"),
	},
	logLevel: "silent",
});
const m = await import(pathToFileURL(join(bundleDirectory, "entry.mjs")).href);

const nextMessage = async (socket) => JSON.parse(String((await once(socket, "message"))[0]));

test("a browser gets live updates, and gets them again after its connection was cut off", async (t) => {
	const database = new m.SqliteDatabase(":memory:");
	await m.applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(
		"INSERT INTO users (id, email, password_hash, name, created_at) VALUES ('user-1', 'owner@example.com', 'hash', 'Owner', 1)",
	);
	const registry = new m.RealtimeHubRegistry();
	const env = { DB: database, KITE_RUNTIME: "node", REALTIME: registry.namespace() };
	registry.bindEnv(env);
	const sockets = new WebSocketServer({ noServer: true });
	const server = createServer();
	server.on("upgrade", async (request, socket, head) => {
		const caller = await m.authorizeRealtimeConnect(
			env,
			new Request(`http://${request.headers.host}${request.url}`, { headers: request.headers }),
		);
		if (!caller.ok) return void socket.end(`HTTP/1.1 ${caller.status} Refused\r\n\r\n`);
		sockets.handleUpgrade(request, socket, head, (ws) => registry.attach(caller.userId, ws, caller.credential));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		for (const client of sockets.clients) client.terminate();
		server.close();
		registry.stop();
		database.db.close();
	});

	const origin = `http://127.0.0.1:${server.address().port}`;
	const address = `${origin.replace("http", "ws")}/api/realtime`;
	const headers = { Cookie: `ep_session=${await m.createSession(env, "user-1")}`, Origin: origin };
	const connect = async () => {
		const socket = new WebSocket(address, { headers });
		await once(socket, "open");
		return socket;
	};
	const notify = (type) =>
		env.REALTIME.getByName("user-1").fetch("http://hub/notify", { method: "POST", body: JSON.stringify({ type }) });

	const stranger = new WebSocket(address, { headers: { Origin: origin } });
	const [refusal] = await once(stranger, "error");
	assert.match(refusal.message, /401/, "nobody connects without signing in");

	const first = await connect();
	const update = nextMessage(first);
	await notify("new_message");
	assert.deepEqual(await update, { type: "new_message" });

	const cut = once(first, "close");
	for (const client of sockets.clients) client.terminate();
	await cut;
	while (registry.connections() > 0) await new Promise((resolve) => setImmediate(resolve));

	const second = await connect();
	assert.equal(registry.connections(), 1);
	const later = nextMessage(second);
	await notify("new_message");
	assert.deepEqual(await later, { type: "new_message" });
});

test("no copy of a package is older than its security fix", () => {
	// A package that pins an old version brings its own copy back; `overrides` in package.json is what prevents it.
	const fixed = { ws: [8, 23, 4], "js-yaml": [4, 3, 3], "fast-xml-parser": [5, 12, 1] };
	const { packages } = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
	for (const [name, least] of Object.entries(fixed)) {
		const copies = Object.entries(packages).filter(([path]) => path.endsWith(`node_modules/${name}`));
		assert.ok(copies.length > 0, `${name} is in the lock file`);
		for (const [path, { version }] of copies) {
			const parts = version.split(".").map(Number);
			const difference = parts.map((part, index) => part - least[index]).find((value) => value !== 0) ?? 0;
			assert.ok(difference >= 0, `${path} is ${version}, older than ${least.join(".")}`);
		}
	}
});
