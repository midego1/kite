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
	["src/app/api/suppressions/route.ts", { GET: "mail:send", DELETE: "mail:send" }],
	["src/app/api/calendar/events/route.ts", { GET: "calendar:read", POST: "calendar:write" }],
	["src/app/api/calendar/changes/route.ts", { GET: "calendar:read" }],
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

/**
 * The files that define the guards, with every use of a guard (and of Drive's inner `driveCaller`) they may hold, in
 * order: their definitions and the one call each makes that hands its scope on as a variable. Anything else there, such
 * as a new helper that lets an app token in with a scope of its own, fails, because routes calling it would not be seen.
 */
const APP_GUARD_DEFINITIONS = new Map([
	["src/lib/api/auth.ts", { names: APP_GUARDS, uses: ["function requireSessionOrAppUser"] }],
	[
		"src/lib/calendar/api-auth.ts",
		{ names: APP_GUARDS, uses: ["function authorizeCalendarRequest", "requireSessionOrAppUser(env, request, scope)"] },
	],
	[
		"src/lib/drive/auth.ts",
		{
			names: [...APP_GUARDS, "driveCaller"],
			uses: [
				"function requireDriveUser",
				"driveCaller(env, request, options)",
				"function driveCaller",
				"requireSessionOrAppUser(env, request, options.scope)",
			],
		},
	],
]);

/** The index just past a string literal that starts at `start` (a quote or a backtick), or past the source. */
function stringEnd(source, start) {
	const quote = source[start];
	for (let index = start + 1; index < source.length; index += 1) {
		if (source[index] === "\\") index += 1;
		else if (quote === "`" && source.startsWith("${", index)) index = placeholderEnd(source, index + 2) - 1;
		else if (source[index] === quote) return index + 1;
	}
	return source.length;
}

/**
 * The index just past the `}` that closes a template placeholder whose code starts at `start`, skipping the strings,
 * templates and braces inside it, so a template nested in a placeholder does not end the outer one.
 */
function placeholderEnd(source, start) {
	let depth = 0;
	for (let index = start; index < source.length;) {
		const char = source[index];
		if (char === '"' || char === "'" || char === "`") {
			index = stringEnd(source, index);
			continue;
		}
		if (char === "{") depth += 1;
		else if (char === "}") {
			if (depth === 0) return index + 1;
			depth -= 1;
		}
		index += 1;
	}
	return source.length;
}

/** The index just past a regular expression literal that starts at `start`, or past the line. */
function regexEnd(source, start) {
	let inClass = false;
	for (let index = start + 1; index < source.length; index += 1) {
		const char = source[index];
		if (char === "\\") index += 1;
		else if (char === "\n") return index;
		else if (char === "[") inClass = true;
		else if (char === "]") inClass = false;
		else if (char === "/" && !inClass) return index + 1;
	}
	return source.length;
}

/** Whether a `/` at `index` starts a regular expression rather than a division (what comes before it decides). */
function startsRegex(source, index) {
	const before = source.slice(Math.max(0, index - 200), index).trimEnd();
	if (before === "" || /[(,=:[!&|?{};+\-*%<>~^]$/.test(before)) return true;
	if (before.endsWith(")")) return closesStatementHead(source, source.lastIndexOf(")", index));
	return /\b(?:return|typeof|case|in|of|void|yield|await|delete|throw|new|else|do)$/.test(before);
}

/** Whether the `)` at `close` ends the head of `if`, `while`, `for` or `with`, after which a `/` starts a regex. */
function closesStatementHead(source, close) {
	let depth = 0;
	for (let index = close; index >= 0; index -= 1) {
		if (source[index] === ")") depth += 1;
		else if (source[index] === "(" && --depth === 0)
			return /\b(?:if|while|for|with)\s*$/.test(source.slice(Math.max(0, index - 20), index));
	}
	return false;
}

const blank = (text) => text.replace(/[^\n]/g, " ");

/**
 * `source` with its comments (and, with `strings`, its string and regex literals, but a template literal with a
 * placeholder, whose code may call anything) blanked, every offset kept.
 */
function codeOnly(source, { strings = false } = {}) {
	let out = "";
	let index = 0;
	while (index < source.length) {
		const char = source[index];
		let end = index + 1;
		let comment = false;
		if (char === '"' || char === "'" || char === "`") end = stringEnd(source, index);
		else if (char === "/" && source[index + 1] === "/") {
			const newline = source.indexOf("\n", index);
			end = newline === -1 ? source.length : newline;
			comment = true;
		} else if (char === "/" && source[index + 1] === "*") {
			const close = source.indexOf("*/", index + 2);
			end = close === -1 ? source.length : close + 2;
			comment = true;
		} else if (char === "/" && startsRegex(source, index)) end = regexEnd(source, index);
		const text = source.slice(index, end);
		const literal = strings && end - index > 1 && !(char === "`" && text.includes("${"));
		out += comment || literal ? blank(text) : text;
		index = end;
	}
	return out;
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
 * Every use of an app guard in `source` (comments left out), whatever its spacing and line breaks:
 * `{ guard, app, scope, problem, text }`, where `app` says the call lets an app token in, `scope` is its literal scope
 * (null when it is not written out), `problem` names a use this test cannot verify and `text` is the use with its
 * spacing made even (`requireDriveUser(request, { scope: "drive:read" })`, `function requireDriveUser`). Import lines
 * are skipped, but one that renames a guard is a problem, and so is a guard defined anywhere but its own module.
 */
function guardCalls(source, names = APP_GUARDS) {
	// Names are found with string contents blanked (a log line may name a guard), arguments read with them kept.
	const code = codeOnly(source);
	const bare = codeOnly(source, { strings: true });
	const calls = [];
	const imports = [...code.matchAll(/^import\b[^;]*?from\s*["'][^"']+["'];?/gm)];
	const inImport = (index) => imports.some((match) => index >= match.index && index < match.index + match[0].length);
	for (const match of bare.matchAll(new RegExp(`(?<![.\\w$])(${names.join("|")})(?![\\w$])`, "g"))) {
		const guard = match[1];
		const after = code.slice(match.index + guard.length);
		if (inImport(match.index)) {
			if (/^\s+as\b/.test(after))
				calls.push({ guard, app: true, scope: null, problem: "imported under another name", text: guard });
			continue;
		}
		if (/\bfunction\s*\*?\s*$/.test(code.slice(Math.max(0, match.index - 40), match.index))) {
			const text = `function ${guard}`;
			calls.push({ guard, app: false, scope: null, problem: "defined outside its module", text });
			continue;
		}
		const open = /^\s*\(/.exec(after);
		const args = open ? bracketed(code, match.index + guard.length + open[0].length - 1) : null;
		if (args === null) {
			calls.push({ guard, app: true, scope: null, problem: "used other than in a call", text: guard });
			continue;
		}
		const parts = topLevelParts(args);
		const text = `${guard}(${parts.map((part) => part.replace(/\s+/g, " ").replace(/\{ (.*?),? \}$/, "{ $1 }")).join(", ")})`;
		calls.push({ ...guardCall(guard, parts), text });
	}
	return calls;
}

/** What a call of `guard` with the arguments `parts` lets in. */
function guardCall(guard, parts) {
	if (guard !== "requireDriveUser") return scoped(guard, parts[2]);
	const options = parts[1];
	if (options === undefined) return { guard, app: false, scope: null, problem: null };
	if (!options.startsWith("{") || !options.endsWith("}"))
		return { guard, app: true, scope: null, problem: "options not written out" };
	let call = { guard, app: false, scope: null, problem: null };
	for (const property of topLevelParts(options.slice(1, -1))) {
		const field = /^["']?(\w+)["']?\s*(?::\s*([\s\S]+))?$/.exec(property);
		if (!field) return { guard, app: true, scope: null, problem: `option ${property} cannot be read` };
		if (field[1] === "scope") call = scoped(guard, field[2] ?? field[1]);
	}
	return call;
}

/** An app call with the scope argument `text`, which must be a literal. */
function scoped(guard, text = "") {
	const scope = literalScope(text);
	return { guard, app: true, scope, problem: scope === null ? `scope ${text || "(none)"} is not written out` : null };
}

/**
 * The exports of a route file this test cannot follow to a method: anything but `export (async) function NAME`,
 * `export const NAME = <one value>` and type exports. `export { GET as DELETE }`, `export let DELETE = GET` or
 * `export const GET = a, DELETE = b` would serve a method under another's guard without a block of its own.
 */
function exportProblems(source) {
	const code = codeOnly(source, { strings: true });
	const problems = [];
	for (const match of code.matchAll(/(?<![.\w$])export(?![\w$])/g)) {
		const rest = code.slice(match.index);
		const line = rest.split("\n")[0].trim();
		if (/^export\s+(?:async\s+)?function\b/.test(rest) || /^export\s+(?:type|interface)\b/.test(rest)) continue;
		const constant = /^export\s+const\s+[\w$]+\s*(?::[^=;]+)?=/.exec(rest);
		if (!constant) {
			problems.push(`unreadable export: ${line}`);
			continue;
		}
		let depth = 0;
		for (const char of rest.slice(constant[0].length)) {
			if ("([{".includes(char)) depth += 1;
			else if (")]}".includes(char)) depth -= 1;
			else if (depth === 0 && char === ";") break;
			else if (depth === 0 && char === ",") {
				problems.push(`one export declares several names: ${line}`);
				break;
			}
		}
	}
	return problems;
}

/** A route file cut at every export (`export const GET = …`, `export (async) function GET(…)`), with its HTTP methods. */
function methodBlocks(source) {
	const code = codeOnly(source);
	const marks = [...code.matchAll(/^export\s+(?:const\s+(\w+)\b|(?:async\s+)?function\s*(\w+)\b)/gm)];
	return marks
		.map((mark, index) => ({
			method: mark[1] ?? mark[2],
			block: code.slice(mark.index, marks[index + 1]?.index ?? code.length),
		}))
		.filter(({ method }) => HTTP_METHODS.has(method));
}

const relative = (file) => path.relative(process.cwd(), file).split(path.sep).join("/");

test("methodBlocks splits on both export forms", () => {
	const blocks = methodBlocks(
		'export const GET = withModule("x", async () => a);\nconst helper = 1;\n// export const PUT = helper;\nexport async function POST() {}\nexport function DELETE() {}\nexport const dynamic = "force-dynamic";\n',
	);
	assert.deepEqual(
		blocks.map(({ method }) => method),
		["GET", "POST", "DELETE"],
	);
	assert.match(blocks[0].block, /const helper = 1;/);
	assert.doesNotMatch(blocks[1].block, /DELETE/);
});

test("exportProblems refuses an export that could serve a method without a block of its own", () => {
	const route =
		'export const dynamic = "force-dynamic";\nexport const GET = withModule("x", async (request) => {\n\tconst a = [1, 2];\n\treturn a;\n});\nexport async function POST() {}\nexport type Body = { a: string };\n// export { GET as PUT };\nconst text = "export { GET as PATCH }";\n';
	assert.deepEqual(exportProblems(route), []);
	for (const extra of [
		"export { GET as DELETE };",
		"export let DELETE = GET;",
		"export var DELETE = GET;",
		"export const PUT = GET, DELETE = GET;",
		'export * from "./other";',
		'export { DELETE } from "./other";',
		"export default GET;",
		"export const { DELETE } = handlers;",
	])
		assert.equal(exportProblems(`${route}${extra}\n`).length, 1, extra);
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
	const wrapped = guardCalls(
		'requireDriveUser(\n\trequest,\n\t{\n\t\tadmin: false,\n\t\tscope: "drive:write",\n\t},\n)',
	);
	assert.deepEqual(
		wrapped.map(({ app, scope, problem, text }) => ({ app, scope, problem, text })),
		[
			{
				app: true,
				scope: "drive:write",
				problem: null,
				text: 'requireDriveUser(request, { admin: false, scope: "drive:write" })',
			},
		],
	);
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
	assert.match(guardCalls("export async function requireDriveUser(request) {}")[0].problem, /defined outside/);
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
	// A guard named in a string is no use of it, but a call inside a template placeholder is.
	assert.deepEqual(shape("console.debug(\"requireDriveUser returned\", 'authorizeCalendarRequest');"), []);
	assert.deepEqual(shape('const note = `${await requireDriveUser(request, { scope: "drive:read" })}`;'), [
		{ guard: "requireDriveUser", app: true, scope: "drive:read", problem: null },
	]);
	// Comments are not code, and a URL in a string or a regex is not a comment.
	assert.deepEqual(
		shape('// requireDriveUser(request, { scope: "drive:read" })\n/* authorizeCalendarRequest(env, request, x) */'),
		[],
	);
	assert.deepEqual(
		shape(
			'const url = "https://example.com"; const slashes = /\\/\\//; requireDriveUser(request, { scope: "drive:read" });',
		),
		[{ guard: "requireDriveUser", app: true, scope: "drive:read", problem: null }],
	);
	// A regex right after an `if (…)` head is a regex, a `/` after a call's `)` a division, and a template nested in a
	// placeholder does not end the outer one: none of them hides the guard call after it.
	const driveRead = [{ guard: "requireDriveUser", app: true, scope: "drive:read", problem: null }];
	for (const before of [
		'if (ok) /"/.test(x);',
		'while (next()) /\\/"/.exec(y);',
		"const half = total(a) / 2; const third = total(b) / 3;",
		'const s = `${`"`}`;',
		'const t = `a ${`b ${"`"} c`} d`;',
	])
		assert.deepEqual(shape(`${before} requireDriveUser(request, { scope: "drive:read" });`), driveRead, before);
	assert.deepEqual(shape('const u = `${`${await requireDriveUser(request, { scope: "drive:read" })}`}`;'), driveRead);
});

test("a guard's own module holds no other way in for an app token", () => {
	const file = "src/lib/drive/auth.ts";
	const { names, uses } = APP_GUARD_DEFINITIONS.get(file);
	const source = readFileSync(file, "utf8");
	const texts = (text) => guardCalls(text, names).map(({ text: use }) => use);
	assert.deepEqual(texts(source), uses);
	// A helper next to the guard that lets an app token in with its own scope would make a session-only route that
	// calls it take one, unseen by the route check.
	for (const helper of [
		'export async function requireDriveReader(request: Request) {\n\treturn requireSessionOrAppUser(getEnv(), request, "drive:read");\n}\n',
		'export function requireDriveReader(request: Request) {\n\treturn requireDriveUser(request, { scope: "drive:read" });\n}\n',
		'export function requireDriveReader(request: Request) {\n\treturn driveCaller(getEnv(), request, { scope: "drive:read" });\n}\n',
	])
		assert.notDeepEqual(texts(`${source}\n${helper}`), uses, helper);
});

test("only the listed routes take an app token, every method with its own scope written out", () => {
	// Every guard use under src must be one this test can read; the guards' own modules hold exactly the uses pinned
	// in APP_GUARD_DEFINITIONS.
	const users = [];
	for (const file of listSources("src")) {
		const name = relative(file);
		const source = readFileSync(file, "utf8");
		const pinned = APP_GUARD_DEFINITIONS.get(name);
		if (pinned) {
			const uses = guardCalls(source, pinned.names).map(({ text }) => text);
			assert.deepEqual(uses, pinned.uses, `${name} uses its guards only as pinned in APP_GUARD_DEFINITIONS`);
			continue;
		}
		const calls = guardCalls(source);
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
		assert.deepEqual(exportProblems(source), [], `${file}: every export is one the method check can follow`);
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
	// stream's re-check), the realtime socket's connect check or the app token module itself.
	const readers = [...listSources("src")]
		.filter((file) => /\bauthenticateAppToken\b/.test(readFileSync(file, "utf8")))
		.map(relative)
		.sort();
	assert.deepEqual(readers, [
		"src/lib/api/app-token.ts",
		"src/lib/api/auth.ts",
		"src/lib/jmap/handler.ts",
		"src/lib/jmap/stream-auth.ts",
		"src/lib/realtime/connect.ts",
	]);
	// Calendar and Drive pass the scope they were given on to the one guard and read no token themselves.
	for (const file of ["src/lib/calendar/api-auth.ts", "src/lib/drive/auth.ts"])
		assert.doesNotMatch(readFileSync(file, "utf8"), /bearerAppToken|kite_at_/, `${file} reads no app token itself`);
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
