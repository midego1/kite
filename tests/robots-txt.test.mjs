import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// public/robots.txt closes the install to crawlers. Only link-preview fetchers may read the home page and its
// preview picture. The matching below follows RFC 9309: an agent's own group replaces `*`, the longest matching
// rule wins, `Allow` wins a tie, `*` matches anything and a final `$` ends the path.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const robots = readFileSync(join(root, "public/robots.txt"), "utf8");

function parseGroups(text) {
	const groups = [];
	let group = null;
	for (const line of text.split("\n")) {
		const match = /^\s*([A-Za-z-]+)\s*:\s*(.*?)\s*$/.exec(line.replace(/#.*/, ""));
		if (!match) continue;
		const field = match[1].toLowerCase();
		if (field === "user-agent") {
			if (!group || group.rules.length > 0) groups.push((group = { agents: [], rules: [] }));
			group.agents.push(match[2].toLowerCase());
		} else if (field === "allow" || field === "disallow") {
			group.rules.push({ allow: field === "allow", pattern: match[2] });
		}
	}
	return groups;
}

const groups = parseGroups(robots);

const matches = (pattern, path) => {
	const anchored = pattern.endsWith("$");
	const body = (anchored ? pattern.slice(0, -1) : pattern)
		.split("*")
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
		.join(".*");
	return new RegExp(`^${body}${anchored ? "$" : ""}`).test(path);
};

function allowed(agent, path) {
	const own = groups.filter((group) => group.agents.includes(agent.toLowerCase()));
	const rules = (own.length > 0 ? own : groups.filter((group) => group.agents.includes("*"))).flatMap(
		(group) => group.rules,
	);
	const [winner] = rules
		.filter((rule) => rule.pattern && matches(rule.pattern, path))
		.sort((a, b) => b.pattern.length - a.pattern.length || Number(b.allow) - Number(a.allow));
	return winner ? winner.allow : true;
}

const PREVIEW_AGENTS = [
	"Twitterbot",
	"LinkedInBot",
	"Slackbot",
	"facebookexternalhit",
	"Facebot",
	"Discordbot",
	"WhatsApp",
	"TelegramBot",
];
// `?` is literal in a rule, so `/?*` opens the home page shared with a query string and nothing under it. It must not
// be written `/?`: see the naive parser below.
const OPEN_PATHS = ["/", "/?utm_source=chat", "/social-preview.jpg"];
const CLOSED_PATHS = [
	"/inbox",
	"/inbox?mailbox=1",
	"/c/admin?ref=chat",
	"/book/user/event",
	"/c/admin",
	"/c/admin/call",
	"/d/token",
	"/login",
	"/setup",
	"/settings",
	"/api/branding",
	"/api/public/booking",
	"/social-preview.jpg.bak",
];

test("link-preview fetchers may read the home page and its picture, and nothing else", () => {
	for (const agent of PREVIEW_AGENTS) {
		for (const path of OPEN_PATHS) assert.equal(allowed(agent, path), true, `${agent} ${path}`);
		for (const path of CLOSED_PATHS) assert.equal(allowed(agent, path), false, `${agent} ${path}`);
	}
});

test("everyone else, search and AI crawlers included, stays out of every path", () => {
	const others = ["SomeBot", "Googlebot", "Bingbot", "GPTBot", "ClaudeBot", "Meta-ExternalAgent", "CCBot"];
	for (const agent of others) {
		for (const path of [...OPEN_PATHS, ...CLOSED_PATHS]) assert.equal(allowed(agent, path), false, `${agent} ${path}`);
	}
});

// Parsers such as Python's urllib.robotparser read a rule as a URL, which drops an empty `?` or `#`, then percent-encode
// it and let the first rule that is a plain prefix of the path win. There `Allow: /?` becomes `Allow: /`: everything.
const quote = (text) =>
	text
		.split("/")
		.map((part) =>
			encodeURIComponent(part).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`),
		)
		.join("/");

function naivelyAllowed(agent, path) {
	const rules = groups.filter((group) => group.agents.includes(agent.toLowerCase())).flatMap((group) => group.rules);
	const rule = rules.find(({ pattern }) => path.startsWith(quote(pattern.replace(/\?(?=#|$)|#$/g, ""))));
	return rule ? rule.allow : true;
}

test("a naive prefix parser still keeps the link-preview fetchers out of bookings, shares and mail", () => {
	for (const agent of PREVIEW_AGENTS) {
		for (const path of ["/c/admin", "/d/x", "/book/u/e", "/inbox"])
			assert.equal(naivelyAllowed(agent, path), false, `${agent} ${path}`);
	}
});

test("only the link-preview fetchers have anything allowed", () => {
	const opened = groups.filter((group) => group.rules.some((rule) => rule.allow)).flatMap((group) => group.agents);
	assert.deepEqual(opened.sort(), PREVIEW_AGENTS.map((agent) => agent.toLowerCase()).sort());
});

test("the picture the rules open is the one the home page names", () => {
	const source = readFileSync(join(root, "src/app/home-metadata-utils.ts"), "utf8");
	const named = /path: "([^"]+)"/.exec(source)?.[1];
	assert.ok(OPEN_PATHS.includes(named), `${named} is not opened to link previews`);
});
