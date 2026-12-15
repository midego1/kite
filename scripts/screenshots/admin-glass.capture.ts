import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import { STORAGE_STATE } from "../../e2e/support/constants";
import { sql } from "../../e2e/support/drive";
import { apiContext } from "../../e2e/support/helpers";
import { seedDemoData } from "./demo-data";

// Review shots of the Admin pages in the glass design for its pull requests, against the seeded e2e server, so only
// invented demo data appears. They are not shipped and not compared: they land in test-results/admin-glass/. Run with
//   KITE_GLASS_SHOTS=1 npx playwright test -c playwright.screenshots.config.ts scripts/screenshots/admin-glass.capture.ts
// KITE_GLASS_SHOTS_DESIGN=classic takes the same shots of the classic design, to compare two branches, and
// KITE_ADMIN_SHOTS_ONLY=domains,storage narrows the pages.
const RECORD = process.env.KITE_GLASS_SHOTS === "1";
const DESIGN = process.env.KITE_GLASS_SHOTS_DESIGN === "classic" ? "classic" : "glass";
const ONLY = process.env.KITE_ADMIN_SHOTS_ONLY?.split(",").filter(Boolean);
const OUT_DIR = path.join(process.cwd(), "test-results", "admin-glass");
const THEMES = ["light", "dark"] as const;
const SIZES = [
	{ width: 1440, height: 900 },
	{ width: 1024, height: 768 },
	{ width: 390, height: 844 },
];

const PAGES: [name: string, path: string][] = [
	["overview", "/admin"],
	["accounts", "/accounts"],
	["account", "/accounts/{account}"],
	["account-mailboxes", "/accounts/{account}/mailboxes"],
	["account-password", "/accounts/{account}/password"],
	["account-permissions", "/accounts/{account}/permissions"],
	["activity", "/activity"],
	["domains", "/domains"],
	["mailboxes", "/mailboxes"],
	["mailbox", "/mailboxes/{mailbox}"],
	["routing", "/routing"],
	["agent", "/agent"],
	["ai-usage", "/ai-usage"],
	["modules", "/modules"],
	["drive-settings", "/drive/settings"],
	["backups", "/backups"],
	["storage", "/storage"],
	["general", "/general"],
	["branding", "/branding"],
	["alerts", "/alerts"],
	["api-keys", "/api-keys"],
	["webhooks", "/webhooks"],
];

/** Pages with something opened: [name, path, how to open it]. */
const STATES: [name: string, path: string, open: (page: Page) => Promise<void>][] = [
	[
		"domain-details",
		"/domains",
		async (page) => {
			await page.getByRole("button", { name: "Show details" }).first().click();
			await expect(page.getByRole("button", { name: "Hide details" })).toBeVisible();
		},
	],
	[
		"domain-add",
		"/domains",
		async (page) => {
			await page.getByRole("button", { name: "New domain" }).click();
			await expect(page.getByRole("dialog", { name: "Add domain" })).toBeVisible();
		},
	],
	[
		"account-add",
		"/accounts",
		async (page) => {
			await page.getByRole("button", { name: "New account" }).click();
			await expect(page.getByRole("dialog")).toBeVisible();
		},
	],
	[
		"store-add",
		"/storage",
		async (page) => {
			await page.getByRole("button", { name: "Add store" }).click();
			await expect(page.getByRole("dialog")).toBeVisible();
		},
	],
	[
		"webhook-add",
		"/webhooks",
		async (page) => {
			await page.getByRole("button", { name: "Add endpoint" }).click();
			await expect(page.getByRole("dialog")).toBeVisible();
		},
	],
	[
		"ai-usage-day",
		"/ai-usage",
		async (page) => {
			await page.locator("button[data-date]").nth(-3).hover();
			await expect(page.getByRole("tooltip")).toBeVisible();
		},
	],
];

/** The ids the detail routes need, and something to show on the lists that start empty. */
async function seed(): Promise<{ account: string; mailbox: string }> {
	await seedDemoData();
	const api = await apiContext(STORAGE_STATE);
	const { domains } = (await (await api.get("/api/domains")).json()) as { domains: { id: string }[] };
	await api.post("/api/accounts", {
		data: { username: "sofia", domainId: domains[0].id, password: "demo-password-change-me", role: "user" },
	});
	const { accounts } = (await (await api.get("/api/accounts")).json()) as {
		accounts: { id: string; role: string }[];
	};
	const { mailboxes } = (await (await api.get("/api/mailboxes")).json()) as { mailboxes: { id: string }[] };
	const hooks = (await (await api.get("/api/webhooks")).json()) as { webhooks: unknown[] };
	if (hooks.webhooks.length === 0)
		await api.post("/api/webhooks", { data: { url: "https://hooks.example.com/kite", events: ["message.inbound"] } });
	await api.dispose();
	// A few days of invented AI usage, so the chart, meters and tables have something to draw.
	sql(
		"INSERT OR REPLACE INTO ai_usage (id, created_at, provider, model, source, input_tokens, output_tokens, cost_usd_micros, reserved, status, error_code) VALUES " +
			[1, 2, 3, 5, 8, 12]
				.map(
					(day) =>
						`('usage_shot_${day}', unixepoch() - ${day * 86_400}, 'anthropic', 'demo-model', 'chat', ${day * 9000}, ${day * 2100}, ${day * 52_000}, 0, '${day === 5 ? "failed" : "ok"}', ${day === 5 ? "'timeout'" : "NULL"})`,
				)
				.join(", "),
	);
	return { account: (accounts.find((item) => item.role !== "admin") ?? accounts[0]).id, mailbox: mailboxes[0].id };
}

async function settle(page: Page) {
	await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
	await page.waitForLoadState("networkidle");
	await expect(page.locator(".animate-pulse")).toHaveCount(0, { timeout: 30_000 });
	await page.evaluate(() => document.fonts.ready);
	await page.waitForTimeout(600);
}

test.skip(!RECORD, "Run with KITE_GLASS_SHOTS=1");
let ids: { account: string; mailbox: string };
test.beforeAll(async () => {
	test.setTimeout(600_000);
	if (RECORD) ids = await seed();
});

for (const theme of THEMES)
	for (const size of SIZES)
		test(`admin ${DESIGN} ${theme} at ${size.width}`, async ({ browser }) => {
			test.setTimeout(1_200_000);
			const phone = size.width < 768;
			const context = await browser.newContext({
				storageState: STORAGE_STATE,
				viewport: size,
				colorScheme: theme,
				...(phone ? { isMobile: true, hasTouch: true } : {}),
			});
			await context.addInitScript(
				([value, design]) => {
					localStorage.setItem("kite-layout-sync", "off");
					localStorage.setItem("kite-theme", value!);
					localStorage.setItem("kite-inbox-design", design!);
				},
				[theme, DESIGN],
			);
			const page = await context.newPage();
			await page.route("**/api/admin/alerts/active", (route) =>
				route.fulfill({ json: { enabled: false, alerts: [], signature: null } }),
			);
			mkdirSync(OUT_DIR, { recursive: true });
			const shot = async (name: string) => {
				const png = await page.screenshot({ animations: "disabled" });
				await sharp(png)
					.webp({ quality: 82 })
					.toFile(path.join(OUT_DIR, `${DESIGN}-${theme}-${size.width}-${name}.webp`));
			};
			for (const [name, route] of PAGES) {
				if (ONLY && !ONLY.includes(name)) continue;
				await page.goto(route.replace("{account}", ids.account).replace("{mailbox}", ids.mailbox));
				await settle(page);
				await shot(name);
			}
			for (const [name, route, open] of STATES) {
				if (ONLY && !ONLY.includes(name)) continue;
				await page.goto(route);
				await settle(page);
				await open(page);
				await page.waitForLoadState("networkidle");
				await page.waitForTimeout(600);
				await shot(name);
			}
			await context.close();
		});
