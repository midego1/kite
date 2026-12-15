import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import sharp from "sharp";
import { BASE_URL, STORAGE_STATE } from "../../e2e/support/constants";
import { createFolder, createLink, shareWith, sql, uploadFile, driveAccount } from "../../e2e/support/drive";
import { apiContext, signInAddress } from "../../e2e/support/helpers";
import { seedDemoData } from "./demo-data";

// Review shots of Drive and the sign-in pages in the glass design for their pull request, against the seeded e2e
// server, so only invented demo data appears. They are not shipped and not compared: they land in
// test-results/drive-glass/. Run with
//   KITE_GLASS_SHOTS=1 npx playwright test -c playwright.screenshots.config.ts scripts/screenshots/drive-glass.capture.ts
// KITE_GLASS_SHOTS_DESIGN=classic takes the same shots of the classic design, to compare two branches, and
// KITE_DRIVE_SHOTS_ONLY=drive,login narrows the screens. The first-run screens come last: they take the admin and
// the domain away from the throwaway database.
const RECORD = process.env.KITE_GLASS_SHOTS === "1";
const DESIGN = process.env.KITE_GLASS_SHOTS_DESIGN === "classic" ? "classic" : "glass";
const ONLY = process.env.KITE_DRIVE_SHOTS_ONLY?.split(",").filter(Boolean);
const OUT_DIR = path.join(process.cwd(), "test-results", "drive-glass");
const THEMES = ["light", "dark"] as const;
const SIZES = [
	{ width: 1440, height: 900 },
	{ width: 1024, height: 768 },
	{ width: 390, height: 844 },
];

type Screen = {
	name: string;
	path: string;
	as: "admin" | "visitor";
	open?: (page: Page) => Promise<void>;
};

const row = (page: Page, name: string) => page.locator(`[data-drive-item="${name}"]`);

async function rowAction(page: Page, name: string, action: string) {
	await page.getByRole("button", { name: `Actions for ${name}` }).click();
	await page.getByRole("menuitem", { name: action, exact: true }).click();
}

let consent = "";
let publicPath = "";

const SCREENS: Screen[] = [
	{ name: "drive", path: "/drive", as: "admin" },
	{
		name: "drive-selection",
		path: "/drive",
		as: "admin",
		open: async (page) => {
			await row(page, "Roadmap.txt").getByRole("checkbox").click();
			await row(page, "Budget 2027.csv").getByRole("checkbox").click();
		},
	},
	{
		name: "drive-menu",
		path: "/drive",
		as: "admin",
		open: async (page) => {
			await page.getByRole("button", { name: "Actions for Roadmap.txt" }).click();
			await expect(page.getByRole("menu")).toBeVisible();
		},
	},
	{
		name: "drive-new-folder",
		path: "/drive",
		as: "admin",
		open: async (page) => {
			await page.getByRole("button", { name: "New folder" }).click();
			await expect(page.getByRole("dialog")).toBeVisible();
		},
	},
	{
		name: "drive-share",
		path: "/drive",
		as: "admin",
		open: async (page) => {
			await rowAction(page, "Design", "Share");
			await expect(page.locator("[data-drive-share]")).toBeVisible();
		},
	},
	{
		name: "drive-move",
		path: "/drive",
		as: "admin",
		open: async (page) => {
			await rowAction(page, "Roadmap.txt", "Move");
			await expect(page.locator("[data-drive-folder-dialog]")).toBeVisible();
		},
	},
	{
		name: "drive-preview",
		path: "/drive",
		as: "admin",
		open: async (page) => {
			await row(page, "Roadmap.txt").getByRole("button", { name: "Roadmap.txt", exact: true }).click();
			await expect(page.locator("[data-drive-preview]")).toBeVisible();
		},
	},
	{
		name: "drive-uploads",
		path: "/drive",
		as: "admin",
		open: async (page) => {
			await page
				.locator("input[data-drive-file-input]")
				.setInputFiles({ name: "Meeting notes.txt", mimeType: "text/plain", buffer: Buffer.from("Notes") });
			await expect(page.getByRole("region", { name: "Uploads" }).getByLabel("Uploaded")).toBeVisible();
		},
	},
	{
		name: "drive-link-folder",
		path: "/drive",
		as: "admin",
		open: async (page) => {
			// The menu is a sheet on phones.
			const link = page.getByRole("button", { name: "Link a folder" });
			const pill = page.locator(".ui-nav-pill");
			if (await pill.isVisible()) await pill.click();
			await link.click();
			await expect(page.locator("[data-drive-mount-dialog]")).toBeVisible();
		},
	},
	{ name: "drive-shared", path: "/drive/shared", as: "admin" },
	{ name: "drive-attachments", path: "/drive/attachments", as: "admin" },
	{ name: "drive-trash", path: "/drive/trash", as: "admin" },
	{ name: "drive-settings", path: "/drive/settings", as: "admin" },
	{ name: "login", path: "/login", as: "visitor" },
	{
		name: "login-error",
		path: "/login",
		as: "visitor",
		open: async (page) => {
			await page.getByLabel("Email").fill("someone@example.com");
			await page.getByLabel("Password").fill("not-the-password");
			await page.getByRole("button", { name: "Sign in", exact: true }).click();
			await expect(page.getByRole("alert").first()).toBeVisible();
		},
	},
	{
		name: "login-code",
		path: "/login",
		as: "visitor",
		open: async (page) => {
			await page.route("**/api/auth/login", (route) =>
				route.fulfill({ json: { mfaRequired: true, challengeToken: "shown-only" } }),
			);
			await page.getByLabel("Email").fill("someone@example.com");
			await page.getByLabel("Password").fill("not-the-password");
			await page.getByRole("button", { name: "Sign in", exact: true }).click();
			await expect(page.getByRole("heading", { name: "Two-factor authentication" })).toBeVisible();
		},
	},
	{ name: "forgot-password", path: "/forgot-password", as: "visitor" },
	{ name: "reset-password", path: "/reset-password?token=shown-only", as: "visitor" },
	{ name: "oauth-consent", path: "{consent}", as: "admin" },
	{ name: "public-link", path: "{public}", as: "visitor" },
];

const FIRST_RUN: Screen[] = [
	{ name: "setup", path: "/setup", as: "visitor" },
	{ name: "onboarding", path: "/setup", as: "admin" },
];

async function seed() {
	await seedDemoData();
	const api = await apiContext(STORAGE_STATE);
	const design = await createFolder(api, "Design");
	await createFolder(api, "Invoices");
	await uploadFile(api, "Roadmap.txt", "Next quarter: the new inbox, Drive and sign-in pages.\n".repeat(40));
	await uploadFile(api, "Budget 2027.csv", "month,amount\nJanuary,1200\n", { contentType: "text/csv" });
	await uploadFile(api, "Kickoff agenda.md", "# Kickoff\n\n- Goals\n- Owners\n", { contentType: "text/markdown" });
	await uploadFile(api, "Logo draft.png", Buffer.alloc(48_000, 7), { contentType: "image/png", parentId: design.id });
	const gone = await uploadFile(api, "Old draft.txt", "No longer needed");
	await api.post("/api/drive/items/bulk", { data: { ids: [gone.id], action: "trash" } });
	const { token } = await createLink(api, design.id);
	publicPath = `/d/${token}`;

	const colleague = await driveAccount(api, "colleague");
	const shared = await createFolder(colleague.api, "Team handbook");
	await shareWith(colleague.api, shared.id, "admin@example.com", "view");
	await colleague.api.dispose();

	const registrar = await apiContext();
	const redirect = "http://127.0.0.1:45933/callback";
	const registered = await registrar.post("/api/oauth/register", {
		data: { client_name: "Desk assistant", redirect_uris: [redirect], token_endpoint_auth_method: "none" },
		headers: { Origin: "" },
	});
	const { client_id: clientId } = (await registered.json()) as { client_id: string };
	consent = `/oauth/authorize?${new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: redirect,
		code_challenge: createHash("sha256").update(randomBytes(32)).digest("base64url"),
		code_challenge_method: "S256",
		state: randomBytes(16).toString("base64url"),
		scope: "mcp:read mcp:draft",
	})}`;
	await registrar.dispose();
	await api.dispose();
}

async function capture(browser: Browser, screen: Screen, theme: string, size: { width: number; height: number }) {
	const phone = size.width < 768;
	const context = await browser.newContext({
		baseURL: BASE_URL,
		storageState: screen.as === "admin" ? STORAGE_STATE : { cookies: [], origins: [] },
		viewport: size,
		colorScheme: theme as "light" | "dark",
		reducedMotion: "reduce",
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
	await page.setExtraHTTPHeaders(signInAddress());
	await page.route("**/api/admin/alerts/active", (route) =>
		route.fulfill({ json: { enabled: false, alerts: [], signature: null } }),
	);
	const settle = async () => {
		await page.waitForLoadState("networkidle");
		await expect(page.locator(".animate-pulse")).toHaveCount(0, { timeout: 30_000 });
		await page.evaluate(() => document.fonts.ready);
		await page.waitForTimeout(800);
	};
	try {
		await page.goto(screen.path.replace("{consent}", consent).replace("{public}", publicPath));
		await expect(page.getByRole("heading").first()).toBeVisible();
		await settle();
		if (screen.open) {
			await screen.open(page);
			await settle();
		}
		const png = await page.screenshot({ animations: "disabled" });
		await sharp(png)
			.webp({ quality: 82 })
			.toFile(path.join(OUT_DIR, `${DESIGN}-${theme}-${size.width}-${screen.name}.webp`));
	} finally {
		await context.close();
	}
}

test.describe.configure({ mode: "serial" });
test.skip(!RECORD, "Run with KITE_GLASS_SHOTS=1");
test.beforeAll(async () => {
	test.setTimeout(600_000);
	if (!RECORD) return;
	mkdirSync(OUT_DIR, { recursive: true });
	await seed();
});

for (const theme of THEMES)
	for (const size of SIZES)
		test(`drive ${DESIGN} ${theme} at ${size.width}`, async ({ browser }) => {
			test.setTimeout(1_200_000);
			for (const screen of SCREENS)
				if (!ONLY || ONLY.includes(screen.name)) await capture(browser, screen, theme, size);
		});

test(`first run ${DESIGN}`, async ({ browser }) => {
	test.setTimeout(1_200_000);
	const wanted = FIRST_RUN.filter((screen) => !ONLY || ONLY.includes(screen.name));
	test.skip(wanted.length === 0, "No first-run screen asked for");
	const takeAll = async (screen: Screen) => {
		for (const theme of THEMES) for (const size of SIZES) await capture(browser, screen, theme, size);
	};
	for (const screen of wanted) {
		if (screen.name === "setup") sql("UPDATE users SET role = 'user' WHERE email = 'admin@example.com'");
		else sql("DELETE FROM domains");
		try {
			await takeAll(screen);
		} finally {
			sql("UPDATE users SET role = 'admin' WHERE email = 'admin@example.com'");
		}
	}
});
