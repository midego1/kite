import { expect, test, type APIRequestContext } from "@playwright/test";
import { createSignedInAccount } from "./support/auto-read";
import { STORAGE_STATE } from "./support/constants";
import { apiContext, suppressMailboxTour, uniqueToken } from "./support/helpers";
import { chooseOption, expectSelectValue } from "./support/select";

// Admin → General → "Default inbox design for new accounts": only accounts created after it is set start with it.

test.describe.configure({ mode: "serial" });
test.use({ storageState: STORAGE_STATE });

let admin: APIRequestContext;

test.beforeAll(async () => {
	admin = await apiContext(STORAGE_STATE);
});

// Every later spec creates accounts, which must start classic again.
test.afterAll(async () => {
	const response = await admin.put("/api/admin/inbox-default", { data: { design: "classic" } });
	expect(response.ok(), await response.text()).toBe(true);
	await admin.dispose();
});

async function savedDesign(api: APIRequestContext) {
	const body = (await (await api.get("/api/settings/layout")).json()) as { layout: { inboxDesign?: string } | null };
	return body.layout?.inboxDesign ?? null;
}

test("the choice applies to accounts created afterwards and to no one else", async ({ page, browser }) => {
	test.setTimeout(150_000);
	const token = uniqueToken().slice(-8);
	const before = await createSignedInAccount(admin, `before${token}`);
	const ownBefore = await savedDesign(admin);

	await page.goto("/general");
	const select = page.getByRole("combobox", { name: "Default inbox design for new accounts" });
	await expect(select).toBeEnabled({ timeout: 60_000 });
	await expectSelectValue(select, "classic");
	await chooseOption(select, "glass");
	await expectSelectValue(select, "glass");
	await page.reload();
	await expectSelectValue(select, "glass");

	const after = await createSignedInAccount(admin, `after${token}`);
	expect(await savedDesign(after.api)).toBe("glass");
	expect(await savedDesign(before.api)).toBeNull();
	expect(await savedDesign(admin)).toBe(ownBefore);

	const context = await browser.newContext({ storageState: await after.api.storageState() });
	const theirs = await context.newPage();
	await suppressMailboxTour(theirs);
	await theirs.goto("/inbox");
	await expect(theirs.locator("html")).toHaveAttribute("data-inbox", "glass", { timeout: 60_000 });
	await context.close();

	// Back to classic: the next account gets nothing saved, and the one made meanwhile keeps its own.
	await chooseOption(select, "classic");
	await expectSelectValue(select, "classic");
	const later = await createSignedInAccount(admin, `later${token}`);
	expect(await savedDesign(later.api)).toBeNull();
	expect(await savedDesign(after.api)).toBe("glass");

	for (const account of [before, after, later]) await account.api.dispose();
});

test("a setting that cannot be loaded says so and can be tried again", async ({ page }) => {
	await page.route("**/api/admin/inbox-default", (route) => route.fulfill({ status: 500, json: { error: "no" } }));
	await page.goto("/general");
	const failed = page.getByRole("alert").filter({ hasText: "Could not load the default inbox design" });
	await expect(failed).toBeVisible({ timeout: 60_000 });
	const select = page.getByRole("combobox", { name: "Default inbox design for new accounts" });
	await expect(select).toHaveCount(0);
	await page.unroute("**/api/admin/inbox-default");
	await page.getByRole("main").getByRole("button", { name: "Try again" }).click();
	await expect(select).toBeEnabled();
	await expectSelectValue(select, "classic");
});

test("only the primary admin may read or change it", async () => {
	const member = await createSignedInAccount(admin, `plain${uniqueToken().slice(-8)}`, "admin");
	expect((await member.api.get("/api/admin/inbox-default")).status()).toBe(403);
	expect((await member.api.put("/api/admin/inbox-default", { data: { design: "glass" } })).status()).toBe(403);
	expect((await admin.put("/api/admin/inbox-default", { data: { design: "sepia" } })).status()).toBe(400);
	await member.api.dispose();
});
