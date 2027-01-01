import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { startServer } from "./support/self-hosted-server.mjs";

// Live updates of the self-hosted server over real `ws` sockets, and the versions of the packages that have been
// replaced because of a security fix.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const nextMessage = async (socket) => JSON.parse(String((await once(socket, "message"))[0]));

test(
	"a browser gets live updates, and gets them again after its connection was cut off",
	{ timeout: 60_000 },
	async (t) => {
		const { open, origin } = await startServer(t);

		const stranger = new WebSocket(`${origin.replace("http", "ws")}/api/realtime`, { headers: { Origin: origin } });
		const [refusal] = await once(stranger, "error");
		assert.match(refusal.message, /401/, "nobody connects without signing in");

		const first = await open();
		const update = nextMessage(first);
		await fetch(`${origin}/announce`);
		assert.deepEqual(await update, { type: "new_message" });

		const cut = once(first, "close");
		first._socket.resetAndDestroy();
		await cut;

		const second = await open();
		const later = nextMessage(second);
		await fetch(`${origin}/announce`);
		assert.deepEqual(await later, { type: "new_message" });
	},
);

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
