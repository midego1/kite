import { expect, test, type Page } from "@playwright/test";
import {
	cloudflareZone as zone,
	fakeCloudflareDomains,
	type FakeCloudflareDomains,
	zoneList,
} from "./support/cloudflare-domains";
import { DOMAIN } from "./support/constants";
import { waitForStartupScreen } from "./support/helpers";

// Admin → Domains, "In Cloudflare, not added yet". Cloudflare is faked in the browser, so no domain is added and no DNS
// is touched; tests/domain-cloudflare-zones.test.mjs and domain-mx-confirmation.test.mjs hold the server's side.
const section = (page: Page) =>
	page.locator("section").filter({ has: page.getByRole("heading", { name: /^In Cloudflare, not added yet/ }) });
const rows = (page: Page) =>
	page.getByRole("list", { name: "Domains in Cloudflare, not added yet" }).getByRole("listitem");
const addDialog = (page: Page) => page.getByRole("dialog", { name: "Add domain" });

const MIXED = zoneList(
	zone(DOMAIN, "added"),
	zone("bakery.example"),
	zone("studio.example", "available", ["mail.studio.example"]),
	zone("newshop.example", "pending"),
	zone("partner.example", "unavailable"),
);

async function openDomains(page: Page, list: FakeCloudflareDomains["list"] = MIXED) {
	const cloudflare = await fakeCloudflareDomains(page, list);
	await page.goto("/domains");
	await expect(page.getByRole("button", { name: `Actions for ${DOMAIN}` })).toBeVisible();
	await waitForStartupScreen(page);
	return cloudflare;
}

test("the list shows what is not added yet, and why some of it cannot be added", async ({ page }) => {
	await openDomains(page);
	await expect(rows(page)).toHaveCount(4);
	await expect(section(page).getByRole("heading")).toHaveText(/4$/);
	await expect(rows(page).filter({ hasText: DOMAIN })).toHaveCount(0);

	await expect(page.getByRole("button", { name: "Add bakery.example" })).toBeEnabled();
	await expect(page.getByRole("button", { name: "Add studio.example" })).toBeEnabled();
	await expect(rows(page).filter({ hasText: "studio.example" })).toContainText("Already in Kite: mail.studio.example");

	const pending = page.getByRole("button", { name: "Add newshop.example" });
	await expect(pending).toBeDisabled();
	await expect(pending).toHaveAccessibleDescription("Not active in Cloudflare yet");
	const claimed = page.getByRole("button", { name: "Add partner.example" });
	await expect(claimed).toBeDisabled();
	await expect(claimed).toHaveAccessibleDescription("In use by another Kite account");

	await expect(section(page)).toContainText("Only domains the Cloudflare API token can read are listed.");
	await expect(page.getByRole("searchbox", { name: "Search domains in Cloudflare" })).toHaveCount(0);
});

test("Add opens the dialog filled in and checked, and nothing is added before it is confirmed there", async ({
	page,
}) => {
	const cloudflare = await openDomains(page);
	const add = page.getByRole("button", { name: "Add bakery.example" });
	await add.focus();
	await page.keyboard.press("Enter");
	const dialog = addDialog(page);
	await expect(dialog.getByLabel("Hostname")).toHaveValue("bakery.example");
	await expect(dialog.getByText("Domain found in Cloudflare as bakery.example")).toBeVisible();
	expect(cloudflare.checked).toEqual(["bakery.example"]);

	// Closing it adds nothing, gives the focus back to the row and leaves no name behind.
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(add).toBeFocused();
	expect(cloudflare.adds).toEqual([]);
	await page.getByRole("button", { name: "New domain" }).click();
	await expect(dialog.getByLabel("Hostname")).toHaveValue("");

	// A name can still be typed.
	await dialog.getByLabel("Hostname").fill("typed.example");
	await dialog.getByLabel("Hostname").blur();
	await expect(dialog.getByText("Domain found in Cloudflare as typed.example")).toBeVisible();
	await page.keyboard.press("Escape");

	await add.click();
	const lookups = cloudflare.lookups;
	const connected = page.waitForRequest(
		(request) => request.method() === "GET" && new URL(request.url()).pathname === "/api/domains",
	);
	cloudflare.list = zoneList(zone("bakery.example", "added"), zone("studio.example"));
	await dialog.getByRole("button", { name: "Add domain" }).click();
	await expect(dialog).toBeHidden();
	expect(cloudflare.adds).toEqual([
		{
			hostname: "bakery.example",
			enableRouting: true,
			sendingProvider: "cloudflare",
			receivingProvider: "cloudflare",
		},
	]);
	// Both lists are asked for again.
	await connected;
	await expect(rows(page)).toHaveCount(1);
	expect(cloudflare.lookups).toBe(lookups + 1);
});

test("other MX records are shown and replaced only after a yes, and asked about again when they changed", async ({
	page,
}) => {
	const cloudflare = await openDomains(page);
	const first = [
		{ content: "ASPMX.mail.example.net", priority: 1 },
		{ content: "alt1.mail.example.net", priority: 5 },
	];
	const second = [{ content: "<b>in.example.org</b>", priority: 10 }];
	let current = first;
	cloudflare.onAdd = (body, route) =>
		JSON.stringify(body.confirmedMxRecords) === JSON.stringify(current)
			? route.fulfill({ json: { id: "dom-demo" } })
			: route.fulfill({
					status: 409,
					json: { error: "This domain receives mail elsewhere.", code: "MX_CONFLICT", records: current },
				});
	await page.getByRole("button", { name: "Add bakery.example" }).click();
	const dialog = addDialog(page);
	const question = page.getByRole("alertdialog");
	await dialog.getByRole("button", { name: "Add domain" }).click();
	await expect(question).toContainText("1 ASPMX.mail.example.net");
	await expect(question).toContainText("5 alt1.mail.example.net");
	expect(cloudflare.adds).toHaveLength(1);

	// No leaves everything as it is, and the dialog stays usable from the keyboard.
	await question.getByRole("button", { name: "Cancel" }).click();
	await expect(question).toBeHidden();
	await expect(dialog.getByRole("status")).toHaveText(/The domain was not added\. Its MX records were left/);
	await expect(page.locator("#add-domain-form")).toBeFocused();
	expect(cloudflare.adds).toHaveLength(1);

	await dialog.getByRole("button", { name: "Add domain" }).click();
	await expect(question).toContainText("Replace the existing MX records?");
	current = second;
	await question.getByRole("button", { name: "Replace records" }).click();
	await expect(question).toContainText("The MX records have changed. Replace these?");
	// Plain text, whatever a record holds.
	await expect(question).toContainText("10 <b>in.example.org</b>");
	await expect(question).not.toContainText("ASPMX");
	await question.getByRole("button", { name: "Replace records" }).click();
	await expect(dialog).toBeHidden();
	expect(cloudflare.adds.map((body) => body.confirmedMxRecords)).toEqual([undefined, undefined, first, second]);
});

test("a slow, refused or failing Cloudflare leaves the connected domains alone", async ({ page }) => {
	let answer = () => {};
	const held = new Promise<void>((resolve) => (answer = resolve));
	const cloudflare = await openDomains(page, async (route) => {
		await held;
		await route.fulfill({
			status: 502,
			json: { error: "The Cloudflare API token may not read zones.", code: "ZONES_FORBIDDEN" },
		});
	});
	// The connected domain is there while the list is still on its way.
	await expect(section(page).getByRole("status", { name: "Loading domains from Cloudflare" })).toBeVisible();
	answer();
	await expect(section(page).getByRole("alert")).toHaveText("The Cloudflare API token may not read zones.");
	await expect(page.getByRole("button", { name: `Actions for ${DOMAIN}` })).toBeEnabled();
	expect(cloudflare.lookups).toBe(1);

	cloudflare.list = MIXED;
	const refresh = section(page).getByRole("button", { name: "Refresh" });
	await refresh.click();
	await expect(rows(page)).toHaveCount(4);
	await expect(section(page).getByRole("alert")).toHaveCount(0);

	// A refresh that fails says so and keeps the list.
	cloudflare.list = (route) => route.fulfill({ status: 429, json: { error: "Wait a minute.", code: "RATE_LIMITED" } });
	await refresh.click();
	await expect(section(page).getByRole("alert")).toHaveText("Wait a minute.");
	await expect(rows(page)).toHaveCount(4);

	cloudflare.list = zoneList(zone(DOMAIN, "added"));
	await refresh.click();
	await expect(section(page)).toContainText("No other domains found");
	await expect(section(page)).toContainText("Zone: Read");
});

test("more than eight domains can be searched", async ({ page }) => {
	const many = Array.from({ length: 60 }, (_, index) => zone(`shop${String(index + 1).padStart(2, "0")}.example`));
	await openDomains(page, { ...zoneList(...many), truncated: true });
	await expect(rows(page)).toHaveCount(50);
	await section(page).getByRole("button", { name: "Show 10 more" }).click();
	await expect(rows(page)).toHaveCount(60);
	await expect(section(page)).toContainText("Only the first 60 domains are shown.");

	const search = page.getByRole("searchbox", { name: "Search domains in Cloudflare" });
	await search.fill("SHOP42");
	await expect(rows(page)).toHaveText([/shop42\.example/]);
	await search.fill("nothing");
	await expect(section(page).getByRole("status")).toHaveText("No domain matches “nothing”.");
});

test("without Cloudflare credentials there is no such list", async ({ page }) => {
	const answered = page.waitForResponse("**/api/domains/available");
	await openDomains(page, { available: false });
	await answered;
	await expect(section(page)).toHaveCount(0);
});

for (const width of [375, 768]) {
	test(`the list fits a screen of ${width} px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 800 });
		const long = `${"long-name-".repeat(6)}x.example`;
		await openDomains(page, zoneList(zone(long), zone("newshop.example", "pending")));
		const add = page.getByRole("button", { name: `Add ${long}` });
		await add.scrollIntoViewIfNeeded();
		await expect(add).toBeInViewport({ ratio: 1 });
		const overflow = await page.evaluate(
			() => document.documentElement.scrollWidth - document.documentElement.clientWidth,
		);
		expect(overflow).toBeLessThanOrEqual(0);
		await add.click();
		await expect(addDialog(page).getByLabel("Hostname")).toHaveValue(long);
	});
}
