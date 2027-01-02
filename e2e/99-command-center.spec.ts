import { expect, test, type Browser, type Page } from "@playwright/test";
import { createSignedInAccount, okJson } from "./support/auto-read";
import { ADMIN, BASE_URL, DOMAIN, STORAGE_STATE } from "./support/constants";
import { contrastBetween } from "./support/contrast";
import { apiContext, askOneByOne, deliverInbound, suppressMailboxTour, uniqueToken } from "./support/helpers";
import { restoreModules, setModuleState } from "./support/modules";

// The empty reading pane's command center (src/components/command-center/): a greeting with the date, the
// counts as tiles, the connected accounts, quick actions and what needs attention (admins), as cards. The
// database notice keeps its place inside the pane (19-updates covers Update now and its progress).

const PENDING_API = "/api/migrations/pending";

test.afterEach(async ({ page }) => {
	await page.unrouteAll({ behavior: "ignoreErrors" });
});

function pane(page: Page) {
	return page.getByTestId("reading-pane-empty");
}

async function openInbox(page: Page) {
	await page.goto("/inbox");
	await expect(pane(page)).toBeVisible();
}

/** Answers the session as a member: the same account, without the admin role. */
async function asMember(page: Page) {
	await askOneByOne(page);
	await page.route("**/api/auth/me", async (route) => {
		const response = await route.fetch();
		const body = (await response.json()) as { user: Record<string, unknown> };
		body.user = { ...body.user, role: "user", isPrimaryAdmin: false };
		await route.fulfill({ response, json: body });
	});
	// The real account behind this session is the owner, who has never dismissed the mailbox tour (it never
	// shows for them); answering as a member makes it eligible, so it would otherwise open here too.
	await suppressMailboxTour(page);
}

test("the pane greets the account, counts the mail and still says what to do", async ({ page }) => {
	await openInbox(page);
	const center = pane(page);
	await expect(center.getByRole("heading", { level: 2 })).toContainText(ADMIN.name);
	await expect(center.getByRole("heading", { level: 2 })).toContainText(/Good (night|morning|afternoon|evening)/);
	// Today's date, in the test's UTC zone, as the pane spells it: weekday, day, month, year.
	const parts = new Intl.DateTimeFormat("en-US", {
		weekday: "long",
		day: "numeric",
		month: "long",
		year: "numeric",
		timeZone: "UTC",
	}).formatToParts(new Date());
	const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
	const today = `${part("weekday")} ${part("day")} ${part("month")} ${part("year")}`;
	await expect(center.getByText(today)).toBeVisible();
	await expect(center.locator("[data-chip=unread]")).toHaveText(/^\d+ unread in Inbox$/);
	await expect(center.locator("[data-chip=unread]")).toHaveAttribute("href", "/inbox");
	await expect(center.getByText(/Select a message to read/)).toBeVisible();
	await expect(center.locator("[data-command-center-kite]")).toBeAttached();
	// The admin sees the attention card with a link to the admin overview.
	const attention = center.getByTestId("command-center-attention");
	await expect(attention).toBeVisible();
	await expect(attention.getByRole("link", { name: "Admin overview" })).toHaveAttribute("href", "/admin");
});

// The pane is drawn with the app's own tokens (the panel fill for its cards, the style's accent for icons and
// links, the page notices) in every style and theme; its text must stay readable (WCAG AA, 4.5:1) on each of
// them, and the greeting shows in every style: in the regular type in Kite and Classic, in the script face only in
// Kite classic (lavender).
for (const style of ["kite", "lavender", "classic"] as const) {
	for (const theme of ["light", "dark"] as const) {
		test(`the pane is readable in the ${style} style, ${theme} theme`, async ({ page }) => {
			await page.addInitScript(
				([s, t]) => {
					localStorage.setItem("kite-style", s);
					localStorage.setItem("kite-theme", t);
				},
				[style, theme],
			);
			await page.route("**/api/admin/overview", async (route) => {
				const response = await route.fetch();
				const body = (await response.json()) as Record<string, unknown>;
				await route.fulfill({ response, json: { ...body, aiErrors: { recent: 3, capped: false } } });
			});
			// The empty accounts card is read here too, whatever accounts earlier specs on this server connected.
			await page.route("**/api/external-accounts", async (route) => {
				if (route.request().method() !== "GET") return route.continue();
				await route.fulfill({
					json: { accounts: [], refusal: null, refusalText: null, presets: [], migrationPending: false },
				});
			});
			await openInbox(page);
			await expect(page.locator("html")).toHaveAttribute("data-style", style);
			await expect(page.locator("html")).toHaveClass(theme === "dark" ? /dark/ : /^(?!.*dark)/);
			const center = pane(page);
			const greeting = center.locator(".command-center-greeting");
			await expect(greeting).toBeVisible();
			await expect(greeting).toHaveText(/^Good (night|morning|afternoon|evening),$/);
			const fonts = await greeting.evaluate((element) => {
				const name = element.parentElement!.querySelector("h2")!;
				return {
					greeting: getComputedStyle(element).fontFamily,
					name: getComputedStyle(name).fontFamily,
					size: getComputedStyle(element).fontSize,
				};
			});
			if (style === "lavender") expect(fonts.greeting).not.toBe(fonts.name);
			else {
				expect(fonts.greeting).toBe(fonts.name);
				expect(fonts.size).toBe("14px");
			}
			expect(await contrastBetween(greeting)).toBeGreaterThanOrEqual(4.5);
			const chip = center.locator("[data-chip=unread]");
			const card = center.getByTestId("command-center-attention");
			const warning = center.getByTestId("command-center-attention-ai-errors");
			const tile = center.locator("[data-quick-action=compose]");
			await expect(warning).toBeVisible();
			// The stat tile: the number in the heading colour, what it counts in the quieter grey under it.
			expect(await contrastBetween(chip)).toBeGreaterThanOrEqual(4.5);
			expect(await contrastBetween(chip.locator("span.text-sm"), chip)).toBeGreaterThanOrEqual(4.5);
			expect(await contrastBetween(card.getByRole("heading", { level: 3 }), card)).toBeGreaterThanOrEqual(4.5);
			expect(await contrastBetween(card.getByRole("link", { name: "Admin overview" }), card)).toBeGreaterThanOrEqual(
				4.5,
			);
			expect(await contrastBetween(warning.locator("p").first(), warning)).toBeGreaterThanOrEqual(4.5);
			expect(await contrastBetween(warning.getByRole("link"), warning)).toBeGreaterThanOrEqual(4.5);
			expect(await contrastBetween(tile.locator("span.truncate"), tile)).toBeGreaterThanOrEqual(4.5);
			expect(await contrastBetween(tile.locator("kbd"))).toBeGreaterThanOrEqual(4.5);
			// The quieter grey text: the hint under the sections and the details at the right of the rows.
			expect(await contrastBetween(center.getByText(/^Select a message to read/))).toBeGreaterThanOrEqual(4.5);
			for (const detail of await card.locator("p > span.shrink-0.text-xs").all())
				expect(await contrastBetween(detail)).toBeGreaterThanOrEqual(4.5);
			// The accounts card has nothing to list here: its empty state and the link out of it stay readable too.
			const empty = center.getByTestId("command-center-accounts").locator("[data-command-center-empty]");
			expect(await contrastBetween(empty.locator("p"))).toBeGreaterThanOrEqual(4.5);
			expect(await contrastBetween(empty.getByRole("link"))).toBeGreaterThanOrEqual(4.5);
			// Every card and tile is a bordered surface on the pane, filled with the panel fill (no gradients or glows),
			// and every card is filled the same way.
			const surfaces = await center.evaluate((root) => {
				const read = (element: Element) => {
					const style = getComputedStyle(element);
					return { border: style.borderTopWidth, fill: style.backgroundColor, image: style.backgroundImage };
				};
				return {
					sections: [...root.querySelectorAll("section")].map(read),
					chips: [...root.querySelectorAll("[data-chip]")].map(read),
					tiles: [...root.querySelectorAll("[data-quick-action]")].map(read),
				};
			});
			expect(surfaces.sections.length).toBeGreaterThan(0);
			for (const surface of [...surfaces.sections, ...surfaces.chips, ...surfaces.tiles]) {
				expect(surface.border).toBe("1px");
				expect(surface.image).toBe("none");
			}
			expect(new Set(surfaces.sections.map((surface) => surface.fill)).size).toBe(1);
			expect(await tile.evaluate((el) => getComputedStyle(el).borderTopWidth)).toBe("1px");
		});
	}
}

test("quick actions open the composer and focus the search", async ({ page }) => {
	await openInbox(page);
	const center = pane(page);
	await center.locator("[data-quick-action=compose]").click();
	await expect(page.getByLabel("To", { exact: true })).toBeVisible();
	await page.getByRole("button", { name: "Close composer" }).click();
	await expect(page.getByLabel("To", { exact: true })).toHaveCount(0);

	await center.locator("[data-quick-action=search]").click();
	await expect(page.locator('input[placeholder*="Search"]')).toBeFocused();
});

test("waiting database updates stay in the notice with Update now, not twice in the list", async ({ page }) => {
	await page.route(`**${PENDING_API}`, (route) =>
		route.fulfill({ json: { pending: 1, names: ["0001_add_column.sql"] } }),
	);
	await openInbox(page);
	const center = pane(page);
	const notice = center.getByRole("region", { name: "Database updates" });
	await expect(notice).toBeVisible();
	await expect(notice).toContainText("1 update waiting");
	await expect(notice.getByRole("button", { name: "Update now" })).toBeVisible();
	await expect(center.getByTestId("command-center-attention")).toBeVisible();
	await expect(center.getByTestId("command-center-attention-migrations")).toHaveCount(0);
});

test("a member gets the greeting and the counts but no admin card, and cannot apply updates", async ({ page }) => {
	await asMember(page);
	await page.route(`**${PENDING_API}`, (route) => route.fulfill({ json: { pending: 1 } }));
	await openInbox(page);
	const center = pane(page);
	await expect(center.getByRole("heading", { level: 2 })).toContainText(ADMIN.name);
	await expect(center.locator("[data-chip=unread]")).toBeVisible();
	await expect(center.getByTestId("command-center-attention")).toHaveCount(0);
	const notice = center.getByRole("region", { name: "Database updates" });
	await expect(notice).toBeVisible();
	await expect(notice.getByRole("button", { name: "Update now" })).toHaveCount(0);
});

test("connected accounts are listed with their state, failures first with a way to fix them", async ({ page }) => {
	const synced = new Date(Date.now() - 3 * 60_000).toISOString();
	await page.route("**/api/external-accounts", async (route) => {
		if (route.request().method() !== "GET") return route.continue();
		await route.fulfill({
			json: {
				accounts: [
					{
						id: "icloud",
						label: "iCloud",
						address: "jamie@icloud.example",
						status: "active",
						sync: { running: false, lastSuccessAt: synced },
					},
					{
						id: "gmail",
						label: "Gmail",
						address: "jamie@gmail.example",
						status: "auth_failed",
						sync: { running: false, lastSuccessAt: null },
					},
				],
				refusal: null,
				refusalText: null,
				presets: [],
				migrationPending: false,
			},
		});
	});
	await openInbox(page);
	const accounts = pane(page).getByTestId("command-center-accounts");
	await expect(accounts).toBeVisible();
	const lines = accounts.getByRole("listitem");
	await expect(lines).toHaveCount(2);
	await expect(lines.nth(0)).toHaveAttribute("data-account-status", "warn");
	await expect(lines.nth(0)).toContainText("Gmail");
	await expect(lines.nth(0).getByRole("link", { name: "Reconnect" })).toHaveAttribute(
		"href",
		"/settings/connected-accounts",
	);
	await expect(lines.nth(1)).toHaveAttribute("data-account-status", "ok");
	await expect(lines.nth(1)).toContainText("iCloud");
	await expect(lines.nth(1)).toContainText("Synced 3 min ago");
	await expect(lines.nth(1).locator("[data-tone]")).toHaveAttribute("data-tone", "ok");
	await expect(accounts.getByRole("link", { name: "Connected accounts" })).toHaveAttribute(
		"href",
		"/settings/connected-accounts",
	);
});

test("without connected accounts the card offers to connect one, or hides when that is not allowed", async ({
	page,
}) => {
	await page.route("**/api/external-accounts", async (route) => {
		if (route.request().method() !== "GET") return route.continue();
		await route.fulfill({
			json: { accounts: [], refusal: null, refusalText: null, presets: [], migrationPending: false },
		});
	});
	await openInbox(page);
	const accounts = pane(page).getByTestId("command-center-accounts");
	await expect(accounts).toContainText("Connect Gmail, iCloud or another account");
	await expect(accounts.getByRole("link", { name: "Connect an account" })).toHaveAttribute(
		"href",
		"/settings/connected-accounts",
	);

	await page.unrouteAll({ behavior: "ignoreErrors" });
	await page.route("**/api/external-accounts", async (route) => {
		if (route.request().method() !== "GET") return route.continue();
		await route.fulfill({
			json: { accounts: [], refusal: "install_off", refusalText: "Off", presets: [], migrationPending: false },
		});
	});
	await openInbox(page);
	await expect(pane(page).getByRole("heading", { level: 2 })).toBeVisible();
	await expect(pane(page).getByTestId("command-center-accounts")).toHaveCount(0);
});

test("Calendar and Money Watch add their cards, which leave when the module is off for the user or the install", async ({
	browser,
}) => {
	const owner = await apiContext(STORAGE_STATE);
	// A new account, so the cards list only what this test made.
	const username = `cc${uniqueToken("")}`;
	const member = await createSignedInAccount(owner, username);
	const context = await browser.newContext({ baseURL: BASE_URL, storageState: await member.api.storageState() });
	try {
		const title = `Standup ${uniqueToken("")}`;
		const now = Date.now();
		await okJson(
			await member.api.post("/api/calendar/events", {
				data: {
					title,
					location: "Room 4",
					startsAt: new Date(now - 60_000).toISOString(),
					endsAt: new Date(now + 30 * 60_000).toISOString(),
				},
			}),
		);
		const vendor = `Northwind ${uniqueToken("").slice(-6)}`;
		const { subscription } = await okJson<{ subscription: { id: string } }>(
			await member.api.post("/api/finance/subscriptions", {
				data: {
					vendor,
					amountMinor: 1200,
					currency: "EUR",
					cycle: "monthly",
					nextRenewalOn: new Date(now + 2 * 86_400_000).toISOString().slice(0, 10),
					reminderDays: 3,
					mailboxId: member.mailboxId,
				},
			}),
		);

		const subject = `Card cache ${uniqueToken("")}`;
		await deliverInbound(member.api, {
			from: `"Card Sender" <${uniqueToken("cs")}@outside.test>`,
			to: `${username}@${DOMAIN}`,
			subject,
			text: "Open me and close me again.",
		});

		const page = await context.newPage();
		await suppressMailboxTour(page);
		const cardRequests: string[] = [];
		page.on("request", (request) => {
			const url = new URL(request.url());
			if (url.pathname === "/api/calendar/events" || url.pathname === "/api/finance/subscriptions")
				cardRequests.push(`${url.pathname}${url.search}`);
		});
		await openInbox(page);
		const center = pane(page);
		const today = center.getByTestId("command-center-today");
		const renewals = center.getByTestId("command-center-renewals");
		const showsBoth = async () => {
			const event = today.getByRole("link", { name: new RegExp(title) });
			await expect(event).toContainText("Now");
			await expect(event).toContainText("Room 4");
			await expect(event).toHaveAttribute("href", /^\/calendar\?date=\d{4}-\d{2}-\d{2}&event=evt_/);
			await expect(today.getByRole("link", { name: "Calendar", exact: true })).toHaveAttribute("href", "/calendar");
			await expect(renewals.getByRole("link", { name: new RegExp(vendor) })).toHaveAttribute(
				"href",
				`/finance?subscription=${subscription.id}`,
			);
			await expect(renewals.getByRole("link", { name: "Subscriptions", exact: true })).toHaveAttribute(
				"href",
				"/finance",
			);
		};
		// The Subscriptions quick action leaves with Money Watch: once it is gone, the pane knows the user's modules.
		const showsNeither = async () => {
			await expect(center.getByRole("heading", { level: 2 })).toBeVisible();
			await expect(center.locator("[data-quick-action=compose]")).toBeVisible();
			await expect(center.locator('[data-quick-action="/finance"]')).toHaveCount(0);
			await expect(today).toHaveCount(0);
			await expect(renewals).toHaveCount(0);
		};
		await showsBoth();
		// Below the quick actions, so nothing visible moves when the cards arrive.
		expect(
			await center.evaluate((root) => {
				const action = root.querySelector("[data-quick-action=compose]");
				const card = root.querySelector('[data-testid="command-center-today"]');
				return !!action && !!card && !!(action.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING);
			}),
		).toBe(true);
		// Money Watch asks only for current rows.
		expect(cardRequests.filter((url) => url.startsWith("/api/finance/"))).toEqual([
			"/api/finance/subscriptions?status=current",
		]);

		// Opening and closing a message brings the pane back without fetching either card again.
		const fetched = cardRequests.length;
		await page.getByRole("main").locator("div.group").filter({ hasText: subject }).first().click();
		await expect(page.getByRole("heading", { name: subject })).toBeVisible();
		await page.goBack();
		await expect(center).toBeVisible();
		await showsBoth();
		expect(cardRequests).toHaveLength(fetched);

		const access = (allowed: boolean) =>
			(["calendar", "finance"] as const).map((moduleId) => ({ userId: member.id, moduleId, allowed }));
		await setModuleState(owner, { access: access(false) });
		await openInbox(page);
		await showsNeither();

		await setModuleState(owner, { access: access(true) });
		await openInbox(page);
		await showsBoth();

		await setModuleState(owner, { modules: { calendar: false, finance: false } });
		await openInbox(page);
		await showsNeither();
	} finally {
		await restoreModules(owner, [member.id]);
		await context.close();
		await member.api.dispose();
		await owner.dispose();
	}
});

/**
 * A new member with two mailboxes, one unread email in the first and none in the other, on the first one's Inbox.
 * `refuseOther` makes every counts request for the other mailbox fail from then on.
 */
async function twoMailboxes(browser: Browser, viewport?: { width: number; height: number }) {
	const owner = await apiContext(STORAGE_STATE);
	const token = uniqueToken("cnt")
		.replace(/[^a-z0-9]/gi, "")
		.slice(-10)
		.toLowerCase();
	const member = await createSignedInAccount(owner, `cnt${token}`);
	const { domains } = await okJson<{ domains: { id: string; hostname: string }[] }>(await owner.get("/api/domains"));
	const domainId = domains.find((domain) => domain.hostname === DOMAIN)!.id;
	const { id: otherId } = await okJson<{ id: string }>(
		await owner.post("/api/mailboxes", { data: { domainId, localPart: `other${token}`, ownerUserId: member.id } }),
	);
	// The other mailbox keeps the Screener new mailboxes start with, so it has both tiles.
	await deliverInbound(member.api, {
		from: "counted@outside.test",
		to: `cnt${token}@${DOMAIN}`,
		subject: `Counted ${token}`,
	});
	const context = await browser.newContext({
		storageState: await member.api.storageState(),
		baseURL: BASE_URL,
		viewport,
	});
	const page = await context.newPage();
	await suppressMailboxTour(page);
	const choose = async (localPart: string) => {
		await page.getByRole("button", { name: /^Switch mailbox, current:/ }).click();
		const switcher = page.getByRole("dialog", { name: "Switch mailbox" });
		await switcher.getByRole("option", { name: new RegExp(`${localPart}@`) }).click();
	};
	return {
		page,
		chooseFirst: () => choose(`cnt${token}`),
		chooseOther: () => choose(`other${token}`),
		async refuseOther() {
			const refused = { count: 0 };
			await page.route("**/api/messages/counts?*", (route) => {
				if (!route.request().url().includes(otherId)) return route.continue();
				refused.count += 1;
				return route.fulfill({ status: 503, body: "{}" });
			});
			return refused;
		},
		async close() {
			await context.close();
			await member.api.dispose();
			await owner.dispose();
		},
	};
}

/** The first try and its three retries: after those the page gives up. */
async function givenUp(page: Page, refused: { count: number }) {
	await expect.poll(() => refused.count, { timeout: 30_000 }).toBeGreaterThanOrEqual(4);
	await page.waitForTimeout(1000);
}

test("a refresh of the counts keeps the tiles; another mailbox's that fail show nothing of the one before", async ({
	browser,
}) => {
	const account = await twoMailboxes(browser);
	const { page } = account;
	try {
		await openInbox(page);
		await account.chooseFirst();
		const chip = pane(page).locator("[data-chip=unread]");
		const inboxLink = page
			.locator("aside")
			.first()
			.getByRole("link", { name: /^Inbox\b/ });
		await expect(chip).toHaveText("1 unread in Inbox");
		await expect(inboxLink).toHaveText(/^Inbox\s*1$/);
		await expect(page).toHaveTitle("Inbox (1)");

		// The same mailbox asked again: its tiles and line stay while the answer is out.
		let held = 0;
		let release!: () => void;
		const answered = new Promise<void>((resolve) => (release = resolve));
		await page.route("**/api/messages/counts?*", async (route) => {
			held += 1;
			await answered;
			await route.continue();
		});
		await page.evaluate(() => window.dispatchEvent(new CustomEvent("kite:messages-changed")));
		await expect.poll(() => held).toBeGreaterThan(0);
		await expect(chip).toBeVisible();
		await expect(pane(page).getByText(/Select a message to read/)).toBeVisible();
		release();
		await page.unrouteAll({ behavior: "wait" });

		const refused = await account.refuseOther();
		await account.chooseOther();
		await givenUp(page, refused);
		await expect(chip).toBeHidden();
		const screener = pane(page).locator("[data-chip=screener]");
		await expect(screener).toHaveCount(1);
		await expect(screener).toBeHidden();
		await expect(pane(page).getByText(/Select a message to read/)).toBeHidden();
		await expect(inboxLink).toHaveText("Inbox");
		await expect(page).toHaveTitle("Inbox");
	} finally {
		await account.close();
	}
});

test("on a phone the Mail tab does not keep the count of the mailbox before", async ({ browser }) => {
	const account = await twoMailboxes(browser, { width: 390, height: 844 });
	const { page } = account;
	try {
		await page.goto("/inbox");
		const bar = page.getByRole("navigation", { name: "Primary" });
		const mail = bar.getByRole("link", { name: /^Mail/ });
		const openMenu = () => bar.getByRole("button", { name: "More navigation" }).click();
		await openMenu();
		await account.chooseFirst();
		await page.keyboard.press("Escape");
		await expect(mail).toHaveAccessibleName(/1 unread/);

		const refused = await account.refuseOther();
		await openMenu();
		await account.chooseOther();
		await page.keyboard.press("Escape");
		await givenUp(page, refused);
		await expect(mail).toHaveAccessibleName("Mail");
	} finally {
		await account.close();
	}
});
