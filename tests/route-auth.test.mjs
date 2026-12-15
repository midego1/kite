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

/**
 * The guards that let an app token in, and where each one's scope is: the third argument of the first two, the
 * `scope` property of Drive's options (Drive without a scope is session-only). The routes are found by these names,
 * never by the text of a call, so a call Prettier wraps over several lines, or one with its scope in a variable, is
 * still seen (and the second fails).
 */
const APP_GUARDS = ["requireSessionOrAppUser", "authorizeCalendarRequest", "requireDriveUser"];
const APP_GUARD_NAME = new RegExp(`\\b(${APP_GUARDS.join("|")})\\b`, "g");
/** The files that define the guards and hand a scope on as a variable; every other caller writes it out. */
const APP_GUARD_DEFINITIONS = new Set(["src/lib/api/auth.ts", "src/lib/calendar/api-auth.ts", "src/lib/drive/auth.ts"]);

/** The index just past a string literal that starts at `start` (a quote or a backtick), or past the source. */
function stringEnd(source, start) {
	const quote = source[start];
	for (let index = start + 1; index < source.length; index += 1) {
		if (source[index] === "\\") index += 1;
		else if (source[index] === quote) return index + 1;
	}
	return source.length;
}

/** The text between the brackets that open at `open`, skipping strings, or null when they never close. */
function bracketed(source, open) {
	let depth = 0;
	for (let index = open; index < source.length;) {
		const char = source[index];
		if (char === '"' || char === "'" || char === "`") {
			index = stringEnd(source, index);
			continue;
		}
		if ("([{".includes(char)) depth += 1;
		else if (")]}".includes(char)) {
			depth -= 1;
			if (depth === 0) return source.slice(open + 1, index);
		}
		index += 1;
	}
	return null;
}

/** `text` cut at the commas outside brackets and strings, each part trimmed, a trailing comma dropped. */
function topLevelParts(text) {
	const parts = [];
	let depth = 0;
	let start = 0;
	for (let index = 0; index < text.length;) {
		const char = text[index];
		if (char === '"' || char === "'" || char === "`") {
			index = stringEnd(text, index);
			continue;
		}
		if ("([{".includes(char)) depth += 1;
		else if (")]}".includes(char)) depth -= 1;
		else if (char === "," && depth === 0) {
			parts.push(text.slice(start, index).trim());
			start = index + 1;
		}
		index += 1;
	}
	parts.push(text.slice(start).trim());
	return parts.at(-1) === "" ? parts.slice(0, -1) : parts;
}

/** The scope an argument names when it is a string literal (no template placeholder), else null. */
function literalScope(text) {
	const match = /^(?:"([^"\\]*)"|'([^'\\]*)'|`([^`\\$]*)`)$/.exec(text);
	return match ? (match[1] ?? match[2] ?? match[3]) : null;
}

/**
 * Every use of an app guard in `source`, whatever its spacing and line breaks: `{ guard, app, scope, problem }`, where
 * `app` says the call lets an app token in, `scope` is its literal scope (null when it is not written out) and
 * `problem` names a use this test cannot verify. Import lines are skipped, but one that renames a guard is a problem.
 */
function guardCalls(source) {
	const calls = [];
	const imports = [...source.matchAll(/^import\b[^;]*?from\s*["'][^"']+["'];?/gm)];
	const inImport = (index) => imports.some((match) => index >= match.index && index < match.index + match[0].length);
	for (const match of source.matchAll(APP_GUARD_NAME)) {
		const guard = match[1];
		const after = source.slice(match.index + guard.length);
		if (inImport(match.index)) {
			if (/^\s+as\b/.test(after)) calls.push({ guard, app: true, scope: null, problem: "imported under another name" });
			continue;
		}
		const open = /^\s*\(/.exec(after);
		const args = open ? bracketed(source, match.index + guard.length + open[0].length - 1) : null;
		if (args === null) {
			calls.push({ guard, app: true, scope: null, problem: "used other than in a call" });
			continue;
		}
		const parts = topLevelParts(args);
		if (guard !== "requireDriveUser") {
			calls.push(scoped(guard, parts[2]));
			continue;
		}
		const options = parts[1];
		if (options === undefined) {
			calls.push({ guard, app: false, scope: null, problem: null });
			continue;
		}
		if (!options.startsWith("{") || !options.endsWith("}")) {
			calls.push({ guard, app: true, scope: null, problem: "options not written out" });
			continue;
		}
		let call = { guard, app: false, scope: null, problem: null };
		for (const property of topLevelParts(options.slice(1, -1))) {
			const field = /^["']?(\w+)["']?\s*(?::\s*([\s\S]+))?$/.exec(property);
			if (!field) call = { guard, app: true, scope: null, problem: `option ${property} cannot be read` };
			else if (field[1] === "scope") call = scoped(guard, field[2] ?? field[1]);
		}
		calls.push(call);
	}
	return calls;
}

/** An app call with the scope argument `text`, which must be a literal. */
function scoped(guard, text = "") {
	const scope = literalScope(text);
	return { guard, app: true, scope, problem: scope === null ? `scope ${text || "(none)"} is not written out` : null };
}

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

test("guardCalls finds a guard by name, however the call is written", () => {
	const shape = (source) =>
		guardCalls(source).map(({ guard, app, scope, problem }) => ({ guard, app, scope, problem }));
	// A call Prettier wrapped over several lines, with a trailing comma.
	assert.deepEqual(
		shape('const auth = await authorizeCalendarRequest(\n\t\tenv,\n\t\trequest,\n\t\t"calendar:read",\n\t);'),
		[{ guard: "authorizeCalendarRequest", app: true, scope: "calendar:read", problem: null }],
	);
	assert.deepEqual(shape("requireSessionOrAppUser (env,request,'mail:read')"), [
		{ guard: "requireSessionOrAppUser", app: true, scope: "mail:read", problem: null },
	]);
	assert.deepEqual(shape('requireDriveUser(\n\trequest,\n\t{\n\t\tadmin: false,\n\t\tscope: "drive:write",\n\t},\n)'), [
		{ guard: "requireDriveUser", app: true, scope: "drive:write", problem: null },
	]);
	// A scope that is not written out cannot be checked, so it is a problem.
	assert.match(guardCalls("authorizeCalendarRequest(env, request, scope)")[0].problem, /not written out/);
	assert.match(guardCalls("requireDriveUser(request, { admin: false, scope })")[0].problem, /not written out/);
	assert.match(guardCalls("requireDriveUser(request, { scope: `drive:${mode}` })")[0].problem, /not written out/);
	assert.match(guardCalls("requireDriveUser(request, options)")[0].problem, /options not written out/);
	assert.match(guardCalls("requireDriveUser(request, { ...options })")[0].problem, /cannot be read/);
	assert.match(guardCalls("const guard = requireDriveUser;")[0].problem, /other than in a call/);
	assert.match(
		guardCalls('import { requireDriveUser as driveUser } from "@/lib/drive/auth";')[0].problem,
		/another name/,
	);
	// Drive without a scope is session-only, and a plain import is no call.
	assert.deepEqual(
		shape(
			'import { driveJson, requireDriveUser } from "@/lib/drive/auth";\nrequireDriveUser(request);\nrequireDriveUser(\n\trequest,\n\t{ admin: true },\n);',
		),
		[
			{ guard: "requireDriveUser", app: false, scope: null, problem: null },
			{ guard: "requireDriveUser", app: false, scope: null, problem: null },
		],
	);
	// Brackets and commas inside strings do not end an argument.
	assert.deepEqual(shape('requireSessionOrAppUser(env, new Request("https://x/(a,b)"), "mail:read")'), [
		{ guard: "requireSessionOrAppUser", app: true, scope: "mail:read", problem: null },
	]);
});

test("only the listed routes take an app token, every method with its own scope written out", () => {
	// Every guard use under src, outside the files that define the guards, must be one this test can read.
	const users = [];
	for (const file of listSources("src")) {
		const name = relative(file);
		if (APP_GUARD_DEFINITIONS.has(name)) continue;
		const calls = guardCalls(readFileSync(file, "utf8"));
		for (const { guard, problem } of calls) assert.equal(problem, null, `${name}: ${guard} ${problem}`);
		if (calls.some(({ app }) => app)) users.push(name);
	}
	assert.deepEqual(
		users.sort(),
		[...APP_TOKEN_ROUTES.keys()].sort(),
		"update APP_TOKEN_ROUTES with the route and its scopes",
	);
	for (const [file, scopes] of APP_TOKEN_ROUTES) {
		const source = readFileSync(file, "utf8");
		const blocks = methodBlocks(source);
		assert.deepEqual(
			blocks.map(({ method }) => method).sort(),
			Object.keys(scopes).sort(),
			`${file}: every exported method has its scope in APP_TOKEN_ROUTES`,
		);
		let seen = 0;
		for (const { method, block } of blocks) {
			const asked = guardCalls(block)
				.filter(({ app }) => app)
				.map(({ scope }) => scope);
			seen += asked.length;
			assert.ok(asked.length > 0, `${file} ${method} calls its guard with the scope written out`);
			assert.deepEqual(new Set(asked), new Set([scopes[method]]), `${file} ${method} asks for ${scopes[method]}`);
		}
		const all = guardCalls(source).filter(({ app }) => app).length;
		assert.equal(seen, all, `${file}: every app guard call is inside an exported method`);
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
	for (const file of [...listSources(path.join(API_ROOT, "drive"))].map(relative)) {
		if (APP_TOKEN_ROUTES.has(file)) continue;
		const calls = guardCalls(readFileSync(file, "utf8"));
		assert.ok(
			calls.every(({ app }) => !app),
			`${file} takes no app token`,
		);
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
