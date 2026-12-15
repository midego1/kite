import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const API_ROOT = path.resolve("src/app/api");

function routeFiles(dir) {
	const files = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) files.push(...routeFiles(full));
		else if (entry.name === "route.ts" || entry.name === "utils.ts") files.push(full);
	}
	return files;
}

test("API route files do not use requireUser, which throws a 500 for unauthenticated callers", () => {
	const files = routeFiles(API_ROOT);
	assert.ok(files.length > 50, "route enumeration found too few files");
	const offenders = files
		.filter((file) => /\brequireUser\b/.test(readFileSync(file, "utf8")))
		.map((file) => path.relative(process.cwd(), file));
	assert.deepEqual(offenders, [], `use requireSessionUser or requireSessionAdmin in: ${offenders.join(", ")}`);
});

/**
 * The REST routes a native app's OAuth token may call besides JMAP (B1 and B8 of the macOS plan), with the app scope
 * each exported method asks for. Adding a route or a method here widens what every signed-in app can reach, so it is a
 * deliberate, reviewed change. Linked folders, Drive's settings, "All attachments" and the calendar feed stay
 * session-only (plan 7.5), so they are not here.
 */
const APP_TOKEN_ROUTES = new Map([
	["src/app/api/remote-images/route.ts", { GET: "mail:read" }],
	["src/app/api/calendar/events/route.ts", { GET: "calendar:read", POST: "calendar:write" }],
	["src/app/api/calendar/events/[eventId]/route.ts", { PATCH: "calendar:write", DELETE: "calendar:write" }],
	["src/app/api/drive/items/route.ts", { GET: "drive:read" }],
	["src/app/api/drive/items/[id]/route.ts", { GET: "drive:read", PATCH: "drive:write", DELETE: "drive:write" }],
	["src/app/api/drive/items/bulk/route.ts", { POST: "drive:write" }],
	["src/app/api/drive/items/[id]/shares/route.ts", { GET: "drive:read", POST: "drive:write", DELETE: "drive:write" }],
	["src/app/api/drive/items/[id]/links/route.ts", { GET: "drive:read", POST: "drive:write" }],
	["src/app/api/drive/links/[id]/route.ts", { PATCH: "drive:write", DELETE: "drive:write" }],
	["src/app/api/drive/folders/route.ts", { POST: "drive:write" }],
	["src/app/api/drive/files/[id]/content/route.ts", { GET: "drive:read" }],
	["src/app/api/drive/uploads/route.ts", { POST: "drive:write" }],
	["src/app/api/drive/uploads/[id]/route.ts", { DELETE: "drive:write" }],
	["src/app/api/drive/uploads/[id]/complete/route.ts", { POST: "drive:write" }],
	["src/app/api/drive/uploads/[id]/parts/[n]/route.ts", { PUT: "drive:write" }],
	["src/app/api/drive/uploads/[id]/part-urls/route.ts", { POST: "drive:write" }],
	["src/app/api/drive/attachments/[id]/save/route.ts", { POST: "drive:write" }],
]);

const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

/** A guard call that lets an app token in, with the scope written out: the three shapes the routes use. */
const APP_GUARD_CALL =
	/\b(?:requireSessionOrAppUser\(env, request, |authorizeCalendarRequest\(env, request, |requireDriveUser\(request, \{ scope: )"([a-z]+:[a-z]+)"/g;

/** A route file cut at every export (`export const GET = …`, `export (async) function GET(…)`), with its HTTP methods. */
function methodBlocks(source) {
	const marks = [...source.matchAll(/^export (?:const (\w+)\b|(?:async )?function (\w+)\b)/gm)];
	return marks
		.map((mark, index) => ({
			method: mark[1] ?? mark[2],
			block: source.slice(mark.index, marks[index + 1]?.index ?? source.length),
		}))
		.filter(({ method }) => HTTP_METHODS.has(method));
}

const relative = (file) => path.relative(process.cwd(), file).split(path.sep).join("/");

test("methodBlocks splits on both export forms", () => {
	const blocks = methodBlocks(
		'export const GET = withModule("x", async () => a);\nconst helper = 1;\nexport async function POST() {}\nexport function DELETE() {}\nexport const dynamic = "force-dynamic";\n',
	);
	assert.deepEqual(
		blocks.map(({ method }) => method),
		["GET", "POST", "DELETE"],
	);
	assert.match(blocks[0].block, /const helper = 1;/);
	assert.doesNotMatch(blocks[1].block, /DELETE/);
});

test("only the listed routes take an app token, every method with its own scope written out", () => {
	const files = routeFiles(API_ROOT);
	// Every route file that lets an app token in (any guard with an app scope, or the session-or-app guard itself).
	const users = files
		.filter((file) => {
			const source = readFileSync(file, "utf8");
			return /\brequireSessionOrAppUser\b/.test(source) || [...source.matchAll(APP_GUARD_CALL)].length > 0;
		})
		.map(relative)
		.sort();
	assert.deepEqual(users, [...APP_TOKEN_ROUTES.keys()].sort(), "update APP_TOKEN_ROUTES with the route and its scopes");
	for (const [file, scopes] of APP_TOKEN_ROUTES) {
		const blocks = methodBlocks(readFileSync(file, "utf8"));
		assert.deepEqual(
			blocks.map(({ method }) => method).sort(),
			Object.keys(scopes).sort(),
			`${file}: every exported method has its scope in APP_TOKEN_ROUTES`,
		);
		for (const { method, block } of blocks) {
			const asked = [...block.matchAll(APP_GUARD_CALL)].map((match) => match[1]);
			assert.ok(asked.length > 0, `${file} ${method} calls its guard with the scope written out`);
			assert.deepEqual(new Set(asked), new Set([scopes[method]]), `${file} ${method} asks for ${scopes[method]}`);
		}
	}
	// Nothing else may read an app token: it goes through the session-or-app guard, the JMAP handler (and its event
	// stream's re-check) or the app token module itself.
	const readers = [...listSources("src")]
		.filter((file) => /\bauthenticateAppToken\b/.test(readFileSync(file, "utf8")))
		.map(relative)
		.sort();
	assert.deepEqual(readers, [
		"src/lib/api/app-token.ts",
		"src/lib/api/auth.ts",
		"src/lib/jmap/handler.ts",
		"src/lib/jmap/stream-auth.ts",
	]);
	// Calendar and Drive pass the scope they were given on to the one guard and read no token themselves.
	for (const [file, call] of [
		["src/lib/calendar/api-auth.ts", "requireSessionOrAppUser(env, request, scope)"],
		["src/lib/drive/auth.ts", "requireSessionOrAppUser(env, request, options.scope)"],
	]) {
		const source = readFileSync(file, "utf8");
		assert.ok(source.includes(call), `${file} goes through requireSessionOrAppUser`);
		assert.doesNotMatch(source, /bearerAppToken|kite_at_/, `${file} reads no app token itself`);
	}
});

test("Drive keeps linked folders, its settings and All attachments session-only", () => {
	for (const file of routeFiles(path.join(API_ROOT, "drive")).map(relative)) {
		if (APP_TOKEN_ROUTES.has(file)) continue;
		const source = readFileSync(file, "utf8");
		assert.doesNotMatch(source, /scope:/, `${file} takes no app token`);
	}
	const save = readFileSync("src/app/api/drive/attachments/[id]/save/route.ts", "utf8");
	assert.match(save, /if \(toMount && app\)/, "an app saves an attachment to Drive only, never to a linked folder");
});

function* listSources(dir) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) yield* listSources(full);
		else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) yield full;
	}
}

test("requireSessionAdmin is exported from the shared session auth module", () => {
	const source = readFileSync("src/lib/api/auth.ts", "utf8");
	assert.match(source, /export async function requireSessionAdmin\(/);
});

test("restore routes check the session mutation origin after authenticating", () => {
	// A restore replaces the whole database, so a cross-site POST carrying the owner's cookie must be refused.
	for (const file of [
		"src/app/api/backups/restore/route.ts",
		"src/app/api/backups/[id]/restore/route.ts",
		"src/app/api/backups/restore/recover/route.ts",
	]) {
		const source = readFileSync(file, "utf8");
		const auth = source.indexOf("requireSessionAdmin(env, request, isPrimaryAdmin)");
		const origin = source.indexOf("if (!hasValidSessionMutationOrigin(request))");
		assert.ok(auth > 0, `${file} authenticates the primary admin`);
		assert.ok(origin > auth, `${file} checks the origin after authenticating`);
		assert.ok(origin < source.search(/\bstart\w+\(env/), `${file} checks the origin before starting the restore`);
	}
});

test("the admin migration route refuses to apply anything while a restore runs", () => {
	const source = readFileSync("src/app/api/admin/migrations/POST.ts", "utf8");
	const guard = source.indexOf("if (await restoreBlocksMigrations(env.BUCKET))");
	assert.ok(guard > source.indexOf("authorizeMigrationRequest(request)"), "after authorizing");
	assert.ok(guard < source.indexOf("createSafetyBackup("), "before the backup and the migrations");
	assert.match(source.slice(guard, guard + 300), /status: 409/);
});
