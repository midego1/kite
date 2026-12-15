import { expect, test, type Page } from "@playwright/test";
import { DOMAIN, STORAGE_STATE } from "./support/constants";
import { apiContext, apiSignIn, signIn, uniqueToken } from "./support/helpers";

// The glass inbox is opt-in: `?inbox=glass` (or the account's layout) puts `data-inbox="glass"` on <html> before
// paint, which brings its design tokens and Fira Sans. Without it the classic design is as it was.

const html = (page: Page) => page.locator("html");
const stored = (page: Page, key: string) => page.evaluate((name) => localStorage.getItem(name), key);
const bodyFont = (page: Page) => page.evaluate(() => getComputedStyle(document.body).fontFamily);
const token = (page: Page, name: string) =>
	page.evaluate((property) => getComputedStyle(document.documentElement).getPropertyValue(property).trim(), name);

function watchFiraRequests(page: Page): string[] {
	const paths: string[] = [];
	page.on("request", (request) => {
		const { pathname } = new URL(request.url());
		if (pathname.startsWith("/fonts/fira-sans/")) paths.push(pathname);
	});
	return paths;
}

async function openInbox(page: Page, query = "") {
	await page.goto(`/inbox${query}`);
	await expect(page.getByRole("button", { name: "Compose new email", exact: true })).toBeVisible({ timeout: 15_000 });
}

test("without the flag the classic inbox is unchanged", async ({ page }) => {
	const fira = watchFiraRequests(page);
	await openInbox(page);
	await expect(html(page)).not.toHaveAttribute("data-inbox", /.*/);
	await expect(html(page)).not.toHaveAttribute("data-inbox-view", /.*/);
	await expect(page.locator('head link[data-kite-font="fira-sans"]')).toHaveCount(0);
	expect(await bodyFont(page)).not.toContain("Fira Sans");
	expect(await token(page, "--ink")).toBe("");
	await page.evaluate(() => document.fonts.ready);
	expect(fira).toEqual([]);
	expect(await stored(page, "kite-inbox-design")).toBeNull();
});

test("?inbox=glass sets data-inbox before React has run", async ({ page }) => {
	// No script file ever arrives, so only the inline scripts in <head> can have touched the document.
	await page.route("**/*", async (route) => {
		if (route.request().resourceType() !== "script") return route.continue();
		await new Promise(() => {});
	});
	await page.goto("/inbox?inbox=glass", { waitUntil: "commit" });
	await expect(html(page)).toHaveAttribute("data-inbox", "glass");
	await expect(html(page)).toHaveAttribute("data-inbox-view", "list");
	await expect(
		page.locator('head link[rel="preload"][as="font"][href="/fonts/fira-sans/fira-sans-400-latin.woff2"]'),
	).toHaveCount(1);
	const hydrated = await page.evaluate(() =>
		[...document.querySelectorAll("body *")].some((element) =>
			Object.keys(element).some((key) => key.startsWith("__react")),
		),
	);
	expect(hydrated).toBe(false);
	await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("the glass design is remembered by the browser, and an explicit Font choice still wins", async ({ page }) => {
	const errors: string[] = [];
	page.on("console", (message) => {
		if (message.type() === "error") errors.push(message.text());
	});
	await openInbox(page, "?inbox=glass");
	await expect(html(page)).toHaveAttribute("data-inbox", "glass");
	expect(await bodyFont(page)).toContain("Fira Sans");
	expect(await token(page, "--ink")).not.toBe("");
	expect(await token(page, "--gap")).toBe("0.75rem");
	const faces = await page.evaluate(async () =>
		(await document.fonts.load('400 14px "Fira Sans"', "Inbox Ł")).map((face) => face.status),
	);
	expect(faces).toEqual(["loaded", "loaded"]);
	expect(errors).toEqual([]);

	// The next load needs no parameter; ?view= counts only for the load it is on.
	await openInbox(page);
	await expect(html(page)).toHaveAttribute("data-inbox", "glass");
	await openInbox(page, "?view=lanes");
	await expect(html(page)).toHaveAttribute("data-inbox-view", "lanes");
	expect(await stored(page, "kite-inbox-view")).toBeNull();
	await openInbox(page);
	await expect(html(page)).toHaveAttribute("data-inbox-view", "list");

	await page.evaluate(() => localStorage.setItem("kite-font", "inter"));
	await openInbox(page);
	await expect(html(page)).toHaveAttribute("data-font", "inter");
	expect(await bodyFont(page)).not.toContain("Fira Sans");
	await page.evaluate(() => {
		localStorage.setItem("kite-font", "opendyslexic");
		localStorage.setItem("kite-font-scope", "everywhere");
	});
	await openInbox(page);
	expect(await bodyFont(page)).toContain("OpenDyslexic");
	// "Text only": the interface keeps the design's own font.
	await page.evaluate(() => localStorage.removeItem("kite-font-scope"));
	await openInbox(page);
	await expect(html(page)).toHaveAttribute("data-font", "opendyslexic");
	expect(await bodyFont(page)).toContain("Fira Sans");

	await openInbox(page, "?inbox=classic");
	await expect(html(page)).not.toHaveAttribute("data-inbox", /.*/);
	await openInbox(page);
	await expect(html(page)).not.toHaveAttribute("data-inbox", /.*/);
});

test("the design chosen on the account reaches a new browser", async ({ browser }) => {
	const admin = await apiContext(STORAGE_STATE);
	const domains = (await (await admin.get("/api/domains")).json()) as { domains: { id: string; hostname: string }[] };
	const username = uniqueToken("glass");
	const password = "glass-inbox-flag-123";
	const created = await admin.post("/api/accounts", {
		data: {
			username,
			domainId: domains.domains.find((domain) => domain.hostname === DOMAIN)!.id,
			password,
			role: "user",
		},
	});
	expect(created.ok(), await created.text()).toBe(true);
	await admin.dispose();
	const email = `${username}@${DOMAIN}`;

	const account = await apiSignIn(email, password);
	const saved = await account.patch("/api/settings/layout", {
		data: { layout: { inboxDesign: "glass", inboxView: "lanes" } },
	});
	expect(saved.status(), await saved.text()).toBe(200);
	const refused = await account.patch("/api/settings/layout", { data: { layout: { inboxDesign: "neon" } } });
	expect(refused.status()).toBe(400);
	await account.dispose();

	const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
	const page = await context.newPage();
	await signIn(page, email, password);
	await expect(page).toHaveURL(/\/inbox/);
	await expect(html(page)).toHaveAttribute("data-inbox", "glass");
	await expect(html(page)).toHaveAttribute("data-inbox-view", "lanes");
	// From the browser's copy, before paint, on the next load.
	await page.reload();
	await expect(html(page)).toHaveAttribute("data-inbox", "glass");
	expect(await stored(page, "kite-inbox-design")).toBe("glass");
	await context.close();
});
