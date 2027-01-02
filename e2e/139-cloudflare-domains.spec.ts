import { expect, test, type Page } from "@playwright/test";
import {
	catchAllConflict,
	cloudflareZone as zone,
	fakeCloudflareDomains,
	type FakeCloudflareDomains,
	ruleElsewhere,
	showDomainsSetUp,
	zoneList,
} from "./support/cloudflare-domains";
import { BASE_URL, DOMAIN } from "./support/constants";
import { waitForStartupScreen } from "./support/helpers";
import { withoutAdmins } from "./support/setup";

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
	await expect(dialog.getByRole("status")).toHaveText(
		"The domain was not added, and nothing was changed in Cloudflare.",
	);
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

test("a catch-all in use is shown and replaced only after a yes to exactly what it does", async ({ page }) => {
	const cloudflare = await openDomains(page);
	const forward = [{ type: "forward", value: ["<i>orders@example.net</i>"] }];
	const worker = [{ type: "worker", value: ["ticket-worker"] }];
	let current = forward;
	cloudflare.onAdd = (body, route) =>
		JSON.stringify(body.confirmedCatchAll) === JSON.stringify(current)
			? route.fulfill({ json: { id: "dom-demo" } })
			: route.fulfill({ status: 409, json: catchAllConflict(current) });
	await page.getByRole("button", { name: "Add bakery.example" }).click();
	const dialog = addDialog(page);
	const question = page.getByRole("alertdialog");
	await dialog.getByRole("button", { name: "Add domain" }).click();
	await expect(question).toContainText("Replace the existing catch-all?");
	await expect(question).toContainText("Forward to <i>orders@example.net</i>");
	await expect(question).toContainText("info@bakery.example: Forward to team@example.net");
	await page.keyboard.press("Escape");
	await expect(question).toBeHidden();
	await expect(dialog.getByRole("status")).toHaveText(
		"The domain was not added, and nothing was changed in Cloudflare.",
	);
	expect(cloudflare.adds).toHaveLength(1);

	await dialog.getByRole("button", { name: "Add domain" }).click();
	await expect(question).toContainText("Replace the existing catch-all?");
	current = worker;
	await question.getByRole("button", { name: "Replace catch-all" }).click();
	await expect(question).toContainText("The catch-all has changed. Replace this one?");
	await expect(question).toContainText("Send to the Worker ticket-worker");
	await question.getByRole("button", { name: "Replace catch-all" }).click();
	await expect(dialog).toBeHidden();
	expect(cloudflare.adds.map((body) => body.confirmedCatchAll)).toEqual([undefined, undefined, forward, worker]);
});

test("an add that fails after its dialog was closed says so on the page until it is dismissed", async ({ page }) => {
	const cloudflare = await openDomains(page);
	let answer = () => {};
	const held = new Promise<void>((resolve) => (answer = resolve));
	cloudflare.onAdd = async (_body, route) => {
		await held;
		await route.fulfill({ status: 400, json: { error: "These MX records were deleted: 1 mx.example.net" } });
	};
	await page.getByRole("button", { name: "Add bakery.example" }).click();
	await addDialog(page).getByRole("button", { name: "Add domain" }).click();
	await expect.poll(() => cloudflare.adds.length).toBe(1);
	await page.keyboard.press("Escape");
	await expect(addDialog(page)).toBeHidden();
	answer();
	const notice = page.getByRole("alert").filter({ hasText: "bakery.example was not added." });
	await expect(notice).toContainText("1 mx.example.net");
	// Starting on another domain does not take it away.
	await page.getByRole("button", { name: "Add studio.example" }).click();
	await expect(addDialog(page)).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(notice).toBeVisible();
	await notice.getByRole("button", { name: "Dismiss" }).click();
	await expect(notice).toHaveCount(0);
});

test("addresses that get no mail on a new subdomain are named after the add", async ({ page }) => {
	const cloudflare = await openDomains(page);
	cloudflare.onAdd = (_body, route) =>
		route.fulfill({ json: { id: "dom-demo", unroutedAddresses: ["hello@kite.bakery.example"] } });
	await page.getByRole("button", { name: "Add bakery.example" }).click();
	await addDialog(page).getByRole("button", { name: "Add domain" }).click();
	await expect(addDialog(page)).toBeHidden();
	const notice = page.getByRole("alert").filter({ hasText: "hello@kite.bakery.example" });
	await expect(notice).toContainText("they get no mail yet");
	await notice.getByRole("button", { name: "Dismiss" }).click();
	await expect(notice).toHaveCount(0);
});

const LINE = "info@bakery.example: Forward to team@example.net";

test("addresses whose own rule sends mail elsewhere are named before the add when they wake, and after it", async ({
	page,
}) => {
	const cloudflare = await openDomains(page);
	cloudflare.wakingRules = ruleElsewhere();
	const added: string[] = [];
	await showDomainsSetUp(page, added);
	cloudflare.onAdd = (_body, route) => {
		added.push("bakery.example");
		cloudflare.list = zoneList(zone("bakery.example", "added"), zone("studio.example"));
		return route.fulfill({ json: { id: "dom-demo", rulesElsewhere: ruleElsewhere() } });
	};
	await page.getByRole("button", { name: "Add bakery.example" }).click();
	const waking = addDialog(page).getByRole("alert").filter({ hasText: "Adding it turns Email Routing on" });
	await expect(waking).toContainText(LINE);
	await addDialog(page).getByRole("button", { name: "Add domain" }).click();
	await expect(addDialog(page)).toBeHidden();
	const notice = page.getByRole("alert").filter({ hasText: "which stays, so Kite does not get their mail" });
	await expect(notice).toContainText(LINE);
	// Both lists show that it was added: it is among the connected domains and no longer among the ones to add.
	await expect(page.getByRole("button", { name: "Actions for bakery.example" })).toBeVisible();
	await expect(rows(page)).toHaveText([/^studio\.example/]);
	await notice.getByRole("button", { name: "Dismiss" }).click();
	await expect(notice).toHaveCount(0);
});

test("an add that fails after its page was left with the dialog open is still said", async ({ page }) => {
	let answer = () => {};
	const held = new Promise<void>((resolve) => (answer = resolve));
	const cloudflare = await openDomains(page);
	cloudflare.onAdd = async (_body, route) => {
		await held;
		await route.fulfill({ status: 400, json: { error: "These MX records were deleted: 1 mx.example.net" } });
	};
	await page.getByRole("button", { name: "Add bakery.example" }).click();
	await addDialog(page).getByRole("button", { name: "Add domain" }).click();
	await expect.poll(() => cloudflare.adds.length).toBe(1);
	// The modal dialog covers the page's own links; the address changes as the Back button would change it.
	await page.evaluate(() => document.querySelector<HTMLAnchorElement>('a[href="/mailboxes"]')!.click());
	await expect(page).toHaveURL(/\/mailboxes$/);
	await expect(addDialog(page)).toHaveCount(0);
	answer();
	await expect(page.getByRole("alert").filter({ hasText: "bakery.example was not added." })).toBeVisible();
});

test("the first setup shows the MX records and the catch-all, and sends exactly what was ticked", async ({
	browser,
}) => {
	const context = await browser.newContext({ baseURL: BASE_URL, storageState: { cookies: [], origins: [] } });
	const page = await context.newPage();
	const hostname = "bakery.example";
	const first = [{ content: "mx1.example.net", priority: 1 }];
	const second = [{ content: "mx2.example.net", priority: 2 }];
	const forward = [{ type: "forward", value: ["orders@example.net"] }];
	const sent: Record<string, unknown>[] = [];
	const answers = [
		{ status: 409, json: { error: "MX", code: "MX_RECORDS_CONFLICT", records: second } },
		{ status: 409, json: catchAllConflict(forward) },
		{ status: 400, json: { error: "Stopped by the e2e test" } },
		{ json: { ok: true, redirect: "/login?setup=1", rulesElsewhere: ruleElsewhere() } },
	];
	await page.route("**/api/setup/prepare", (route) => route.fulfill({ json: { checks: [], migrated: false } }));
	await page.route("**/api/setup/status", (route) =>
		route.fulfill({
			json: {
				hasAdminAccount: false,
				hasPrimaryDomain: true,
				primaryDomain: { hostname, sendingRequested: true },
				telemetry: { forcedOff: true, endpoint: null },
			},
		}),
	);
	await page.route("**/api/setup/domain/mx", (route) =>
		route.fulfill({ json: { records: first, wakingRules: ruleElsewhere() } }),
	);
	// The registration never reaches the server: this database already has its owner.
	await page.route("**/api/auth/register", async (route) => {
		sent.push(route.request().postDataJSON());
		await route.fulfill(answers[sent.length - 1]);
	});
	try {
		await withoutAdmins(() => page.goto("/setup"));
		await page.getByRole("button", { name: "Continue" }).click();
		const records = page.getByRole("list", { name: "Existing MX records" });
		await expect(records.getByRole("listitem")).toHaveText(["1 mx1.example.net"]);
		await expect(page.getByRole("alert").filter({ hasText: "these old rules" })).toContainText(LINE);
		const create = page.getByRole("button", { name: "Create account" });
		await expect(create).toBeDisabled();
		await page.getByLabel("Username").fill("owner");
		await page.getByLabel("Password").fill("owner-password-123");
		await page.getByLabel("Recovery email").fill("owner@example.net");
		const replaceMx = page.getByRole("checkbox", { name: "Replace existing MX records" });
		await replaceMx.click();
		await create.click();

		await expect(page.getByText("The MX records have changed.")).toBeVisible();
		await expect(records.getByRole("listitem")).toHaveText(["2 mx2.example.net"]);
		await expect(replaceMx).not.toBeChecked();
		await replaceMx.click();
		await create.click();

		await expect(page.getByText("Forward to orders@example.net")).toBeVisible();
		const question = page.getByRole("alert").filter({ hasText: "Forward to orders@example.net" });
		await expect(question.getByRole("list", { name: "Addresses with a rule of their own" })).toContainText(LINE);
		await expect(create).toBeDisabled();
		await page.getByRole("checkbox", { name: "Replace the existing catch-all" }).click();
		await create.click();
		await expect(page.getByText("Stopped by the e2e test")).toBeVisible();
		expect(sent.map((body) => [body.confirmedMxRecords, body.confirmedCatchAll])).toEqual([
			[first, undefined],
			[second, undefined],
			[second, forward],
		]);

		// Done, and what the sign-in page cannot say is read first.
		await create.click();
		await expect(page.getByRole("heading", { name: "Your account is ready" })).toBeVisible();
		await expect(page.getByRole("alert")).toContainText(LINE);
		await expect(page.getByRole("button", { name: "Continue to sign in" })).toBeFocused();
	} finally {
		await context.close();
	}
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
	await expect(section(page)).toContainText("Not every domain could be listed.");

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
