import { createHash, randomBytes } from "node:crypto";
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { BASE_URL, DOMAIN, STORAGE_STATE } from "./support/constants";
import { expectNightText } from "./support/contrast";
import { createFolder, driveAccount, uploadFile } from "./support/drive";
import { apiContext, signInAddress, suppressMailboxTour } from "./support/helpers";
import { withoutAdmins } from "./support/setup";

// Drive and the sign-in pages in the glass design, on a desktop and a phone, in both themes, and nothing of it in the
// classic design. The design is chosen for each test's own browser, so no other spec sees it.

type Options = { width?: number; height?: number; phone?: boolean; design?: string; theme?: string };

async function openContext(
	browser: Browser,
	storageState: Awaited<ReturnType<BrowserContext["storageState"]>> | string | undefined,
	{ width = 1440, height = 900, phone = false, design = "glass", theme = "light" }: Options = {},
) {
	const context = await browser.newContext({
		baseURL: BASE_URL,
		storageState: storageState ?? { cookies: [], origins: [] },
		viewport: { width, height },
		...(phone ? { isMobile: true, hasTouch: true } : {}),
	});
	await context.addInitScript(
		([chosen, colours]) => {
			localStorage.setItem("kite-inbox-design", chosen!);
			localStorage.setItem("kite-theme", colours!);
			// What <html> says when the document has been parsed, before the app has run.
			document.addEventListener("DOMContentLoaded", () => {
				const seen = document.documentElement.getAttribute("data-design") ?? "classic";
				document.documentElement.setAttribute("data-e2e-first-design", seen);
			});
		},
		[design, theme],
	);
	const page = await context.newPage();
	await suppressMailboxTour(page);
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	return { context, page, errors };
}

/** A computed style of the element. */
const style = (locator: Locator, property: string) =>
	locator.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);

/** The value a colour token of the design has where the element is, as the browser computes a colour. */
const token = (locator: Locator, name: string) =>
	locator.evaluate((element, variable) => {
		const probe = document.createElement("span");
		probe.style.backgroundColor = `var(${variable})`;
		element.appendChild(probe);
		const colour = getComputedStyle(probe).backgroundColor;
		probe.remove();
		return colour;
	}, name);

const heading = (page: Page, name: string) => page.getByRole("heading", { name, level: 1 });
const row = (page: Page, name: string) => page.locator(`[data-drive-item="${name}"]`);

async function driveWithFiles(name: string) {
	const admin = await apiContext(STORAGE_STATE);
	const account = await driveAccount(admin, name);
	await createFolder(account.api, "Projects");
	await uploadFile(account.api, "notes.txt", "Notes for the glass design");
	await admin.dispose();
	return account;
}

test("Drive's listing, menus, dialogs and uploads are glass", async ({ browser }) => {
	test.setTimeout(150_000);
	const account = await driveWithFiles("glassdrive");
	const { context, page, errors } = await openContext(browser, await account.api.storageState());
	try {
		await page.goto("/drive");
		await expect(row(page, "notes.txt")).toBeVisible({ timeout: 60_000 });
		await expect(page.locator("html")).toHaveAttribute("data-design", "glass");

		// The files lie on the list sheet itself: no white box of their own.
		const body = page.locator('[data-area="drive"] .drive-body');
		await expect(body).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
		await expect(row(page, "notes.txt")).toHaveCSS("border-radius", "10px");

		await row(page, "notes.txt").getByRole("checkbox").click();
		await expect(row(page, "notes.txt")).toHaveAttribute("data-selected", "true");
		expect(await style(row(page, "notes.txt"), "background-color")).toBe(
			await token(row(page, "notes.txt"), "--row-open"),
		);
		const bulk = page.locator('[data-area="drive"] .drive-bulk');
		expect(await style(bulk, "background-color")).toBe(await token(bulk, "--chip"));
		await row(page, "notes.txt").getByRole("checkbox").click();

		await page.getByRole("button", { name: "New folder" }).click();
		const create = page.getByRole("dialog", { name: "New folder" });
		await expect(create).toHaveAttribute("data-area", "drive");
		await expect(create).toHaveCSS("border-radius", "18px");
		await create.getByLabel("Name").fill("Reports");
		await create.getByRole("button", { name: "Create" }).click();
		await expect(row(page, "Reports")).toBeVisible();

		await row(page, "notes.txt").getByRole("button", { name: "Actions for notes.txt" }).click();
		const menu = page.getByRole("menu");
		await expect(menu).toHaveAttribute("data-area", "drive");
		await menu.getByRole("menuitem", { name: "Move", exact: true }).click();
		const move = page.locator("[data-drive-folder-dialog]");
		await expect(move).toHaveAttribute("data-area", "drive");
		await expect(move.locator(".drive-well")).toHaveCSS("border-radius", "10px");
		await page.keyboard.press("Escape");
		await expect(move).toHaveCount(0);

		await page.locator("input[data-drive-file-input]").setInputFiles({
			name: "added.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("added"),
		});
		const uploads = page.getByRole("region", { name: "Uploads" });
		await expect(uploads.getByLabel("Uploaded")).toBeVisible();
		await expect(uploads).toHaveCSS("border-radius", "14px");
		expect(await style(uploads, "background-color")).toBe(await token(uploads, "--glass-float"));
		await expect(row(page, "added.txt")).toBeVisible();
		expect(errors).toEqual([]);
	} finally {
		await context.close();
		await account.api.dispose();
	}
});

test("Drive keeps its glass on a phone at night, and none of it in the classic design", async ({ browser }) => {
	test.setTimeout(150_000);
	const account = await driveWithFiles("glassphone");
	const state = await account.api.storageState();
	const phone = await openContext(browser, state, { width: 390, height: 844, phone: true, theme: "dark" });
	const classic = await openContext(browser, state, { design: "classic" });
	try {
		await phone.page.goto("/drive");
		await expect(row(phone.page, "notes.txt")).toBeVisible({ timeout: 60_000 });
		await expect(phone.page.locator('[data-area="drive"] .drive-body')).toHaveCSS(
			"background-color",
			"rgba(0, 0, 0, 0)",
		);
		await expect(row(phone.page, "notes.txt")).toHaveCSS("border-radius", "10px");
		const wide = await phone.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
		expect(wide).toBe(false);
		await expectNightText(row(phone.page, "notes.txt").getByText("notes.txt", { exact: true }));

		await classic.page.goto("/drive");
		await expect(row(classic.page, "notes.txt")).toBeVisible({ timeout: 60_000 });
		await expect(classic.page.locator("html")).not.toHaveAttribute("data-design", "glass");
		await expect(row(classic.page, "notes.txt")).toHaveCSS("box-shadow", "none");
		await expect(classic.page.locator('[data-area="drive"] .drive-body')).not.toHaveCSS(
			"background-color",
			"rgba(0, 0, 0, 0)",
		);
		expect([...phone.errors, ...classic.errors]).toEqual([]);
	} finally {
		await phone.context.close();
		await classic.context.close();
		await account.api.dispose();
	}
});

test("Drive settings is drawn as an Admin page on a hard load", async ({ browser }) => {
	const { context, page, errors } = await openContext(browser, STORAGE_STATE);
	try {
		await page.goto("/drive/settings");
		await expect(heading(page, "Drive")).toBeVisible({ timeout: 60_000 });
		const panel = page.locator('main [data-area="admin"] > .section-panel').last();
		// glass-admin.css turns the classic hairline grey into the design's.
		await expect
			.poll(async () => (await style(panel, "--color-neutral-200")) === (await style(panel, "--hair")))
			.toBe(true);
		expect(errors).toEqual([]);
	} finally {
		await context.close();
	}
});

test("the sign-in pages are classic until this browser chose the design", async ({ browser }) => {
	const { context, page } = await openContext(browser, undefined, { design: "classic" });
	try {
		await page.goto("/login");
		await expect(heading(page, "Sign in")).toBeVisible({ timeout: 60_000 });
		await expect(page.locator("html")).not.toHaveAttribute("data-design", "glass");
		await expect(page.locator("html")).toHaveAttribute("data-e2e-first-design", "classic");
		const card = page.locator("section.auth-card");
		await expect(card).not.toHaveCSS("border-radius", "18px");
		await expect(card).toHaveCSS("background-color", "rgb(255, 255, 255)");
		// The pixel sky is there either way.
		await expect(page.locator("[data-glass-scope].auth-sky canvas")).toHaveCount(1);
	} finally {
		await context.close();
	}
});

for (const theme of ["light", "dark"])
	test(`the sign-in and password pages are glass before paint in a browser that chose it (${theme})`, async ({
		browser,
	}) => {
		const { context, page, errors } = await openContext(browser, undefined, { theme });
		try {
			await page.setExtraHTTPHeaders(signInAddress());
			await page.goto("/login");
			await expect(heading(page, "Sign in")).toBeVisible({ timeout: 60_000 });
			await expect(page.locator("html")).toHaveAttribute("data-e2e-first-design", "glass");
			await expect(page.locator("html")).not.toHaveAttribute("data-inbox", "glass");
			const card = page.locator("section.auth-card");
			await expect(card).toHaveCSS("border-radius", "18px");
			// Nothing is blurred over the moving sky.
			await expect(card).toHaveCSS("backdrop-filter", "none");
			expect(await style(card, "background-color")).toBe(await token(card, "--glass-float"));
			await expect(page.locator("[data-glass-scope].auth-sky canvas")).toHaveCount(1);
			await expect(page.getByLabel("Email")).toHaveCSS("border-radius", "10px");
			const submit = page.getByRole("button", { name: "Sign in", exact: true });
			expect(await style(submit, "background-image")).toContain("linear-gradient");

			await page.getByLabel("Email").fill("nobody@example.com");
			await page.getByLabel("Password").fill("not-the-password");
			await submit.click();
			const error = page.locator("#login-error");
			await expect(error).toBeVisible();
			expect(await style(error, "background-color")).toBe(await token(error, "--warn-wash"));

			await page.getByRole("link", { name: "Forgot password?" }).click();
			await expect(page).toHaveURL(/\/forgot-password$/);
			await expect(page.locator("section.auth-card")).toHaveCSS("border-radius", "18px");
			await page.goto("/reset-password");
			await expect(page.locator("section.auth-card")).toHaveCSS("border-radius", "18px");
			// The refused sign-in is the only error the browser may report.
			expect(errors).toEqual([]);
		} finally {
			await context.close();
		}
	});

test("the consent screen of an app that asks to connect is glass", async ({ browser }) => {
	const client = await apiContext();
	const redirect = "http://127.0.0.1:45932/callback";
	const registered = await client.post("/api/oauth/register", {
		data: { client_name: "Glass client", redirect_uris: [redirect], token_endpoint_auth_method: "none" },
		headers: { Origin: "" },
	});
	expect(registered.status(), await registered.text()).toBe(201);
	const { client_id: clientId } = (await registered.json()) as { client_id: string };
	const query = new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: redirect,
		code_challenge: createHash("sha256").update(randomBytes(32)).digest("base64url"),
		code_challenge_method: "S256",
		state: randomBytes(16).toString("base64url"),
		scope: "mcp:read",
	});
	const { context, page, errors } = await openContext(browser, STORAGE_STATE);
	try {
		await page.goto(`/oauth/authorize?${query}`);
		await expect(heading(page, "Allow Glass client to use Kite?")).toBeVisible({ timeout: 60_000 });
		await expect(page.locator("section.auth-card")).toHaveCSS("border-radius", "18px");
		const caution = page.locator(".auth-caution");
		expect(await style(caution, "background-color")).toBe(await token(caution, "--caution-wash"));
		expect(errors).toEqual([]);
	} finally {
		await context.close();
		await client.dispose();
	}
});

/** The element's left edge, to tell which side of another it is drawn on. */
const left = async (locator: Locator) => (await locator.boundingBox())!.x;
const overflows = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);

test("Drive mirrors for a right-to-left reader", async ({ browser }) => {
	test.setTimeout(150_000);
	const account = await driveWithFiles("glassrtl");
	const { context, page, errors } = await openContext(browser, await account.api.storageState());
	await context.addInitScript(() => localStorage.setItem("kite-interface-direction", "rtl"));
	try {
		await page.goto("/drive");
		const file = row(page, "notes.txt");
		await expect(file).toBeVisible({ timeout: 60_000 });
		await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
		await expect(page.locator("html")).toHaveAttribute("data-design", "glass");
		// The checkbox starts the line, at the right, and the row's menu ends it.
		const menu = file.getByRole("button", { name: "Actions for notes.txt" });
		expect(await left(file.getByRole("checkbox"))).toBeGreaterThan(await left(menu));
		expect(await overflows(page)).toBe(false);
		expect(errors).toEqual([]);
	} finally {
		await context.close();
		await account.api.dispose();
	}
});

for (const direction of ["ltr", "rtl"])
	test(`the first-run setup is glass and reads ${direction === "rtl" ? "right to left" : "left to right"}`, async ({
		browser,
	}) => {
		test.setTimeout(120_000);
		const { context, page, errors } = await openContext(browser, undefined, { theme: "dark" });
		await context.addInitScript((value) => localStorage.setItem("kite-interface-direction", value), direction);
		await page.route("**/api/setup/prepare", (route) => route.fulfill({ json: { checks: [], migrated: false } }));
		await page.route("**/api/setup/status", (route) =>
			route.fulfill({
				json: {
					hasAdminAccount: false,
					hasPrimaryDomain: true,
					primaryDomain: { hostname: DOMAIN, sendingRequested: true },
					telemetry: { forcedOff: true, endpoint: null },
				},
			}),
		);
		try {
			await withoutAdmins(() => page.goto("/setup"));
			await expect(heading(page, "Prepare installation")).toBeVisible({ timeout: 60_000 });
			await expect(page.locator("html")).toHaveAttribute("data-e2e-first-design", "glass");
			await expect(page.locator("html")).toHaveAttribute("dir", direction);
			const card = page.locator("section.auth-card");
			await expect(card).toHaveCSS("border-radius", "18px");
			expect(await style(card, "background-color")).toBe(await token(card, "--glass-float"));
			await expectNightText(heading(page, "Prepare installation"));

			const steps = card.getByRole("list", { name: "Setup steps" }).getByRole("listitem");
			const current = card.locator('[aria-current="step"]');
			expect(await style(current, "background-color")).toBe(await token(current, "--segment-on"));
			const [first, second] = [await left(steps.nth(0)), await left(steps.nth(1))];
			if (direction === "rtl") expect(first).toBeGreaterThan(second);
			else expect(first).toBeLessThan(second);
			expect(await overflows(page)).toBe(false);
			expect(errors).toEqual([]);
		} finally {
			await context.close();
		}
	});
