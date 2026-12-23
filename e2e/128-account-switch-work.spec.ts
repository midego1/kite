import { expect, test, type APIRequestContext, type BrowserContext, type Page } from "@playwright/test";
import { BASE_URL, DOMAIN, STORAGE_STATE } from "./support/constants";
import { AUTO_READ_ACCOUNT_PASSWORD, createSignedInAccount } from "./support/auto-read";
import {
	apiContext,
	deliverInbound,
	retireAccount,
	setSendingSettings,
	signIn,
	uniqueToken,
	waitForMessage,
} from "./support/helpers";

/**
 * What a tab with unfinished work does when its account is no longer the browser's (src/lib/auth/tab-account.ts): it
 * covers the page, loses nothing, and finishes what waited once its own account is signed in again.
 */

const SESSION_KEY = "kite-session-user";
const NEVER_KEY = "kite-translate-never";

test.use({ storageState: { cookies: [], origins: [] } });

const token = uniqueToken("work").toLowerCase();
const first = { username: `left-${token}`, id: "", api: null as APIRequestContext | null };
const second = { username: `next-${token}`, id: "", api: null as APIRequestContext | null };
const mine = `Private ${token}`;
let admin: APIRequestContext;

test.beforeAll(async () => {
	admin = await apiContext(STORAGE_STATE);
	for (const [account, translateNever] of [
		[first, ["de"]],
		[second, ["fr"]],
	] as const) {
		const created = await createSignedInAccount(admin, account.username);
		account.id = created.id;
		account.api = created.api;
		const saved = await created.api.patch("/api/settings/layout", {
			data: { layout: { mailboxTourDismissed: true, translateNever } },
		});
		expect(saved.ok(), await saved.text()).toBe(true);
	}
	await setSendingSettings(first.api!, { previewEnabled: false, undoSeconds: 30 });
	await deliverInbound(first.api!, {
		from: "sender@elsewhere.example",
		to: `${first.username}@${DOMAIN}`,
		subject: mine,
		text: "For the first user only.",
	});
});

test.afterAll(async () => {
	for (const account of [first, second]) {
		if (account.id) await retireAccount(admin, account.id, account.username);
		await account.api?.dispose();
	}
	await admin.dispose();
});

const row = (page: Page) => page.locator("[data-message-row]").filter({ hasText: mine });
const notice = (page: Page) => page.getByRole("alertdialog");
/** By attribute, not by role: under the cover the bar has no role for anyone. */
const undoBar = (page: Page) => page.locator('[role="status"]').filter({ hasText: /Sending in \d+s/ });
const goBack = (page: Page) =>
	notice(page)
		.getByRole("button", { name: `Go back to ${first.username}@${DOMAIN}` })
		.click();

async function signInFirst(page: Page) {
	await signIn(page, `${first.username}@${DOMAIN}`, AUTO_READ_ACCOUNT_PASSWORD);
	await expect(row(page)).toBeVisible({ timeout: 30_000 });
}

/** Another tab's switch that changed the cookie and closed before it told the others. */
async function halfFinishedSwitch(context: BrowserContext) {
	const response = await context.request.post("/api/auth/login", {
		headers: { Origin: BASE_URL },
		data: { email: `${second.username}@${DOMAIN}`, password: AUTO_READ_ACCOUNT_PASSWORD },
	});
	expect(response.ok(), await response.text()).toBe(true);
}

/** The session ends on the server; no tab is told. */
async function endSession(context: BrowserContext) {
	const response = await context.request.post("/api/auth/logout", { headers: { Origin: BASE_URL } });
	expect(response.ok(), await response.text()).toBe(true);
}

async function openDraft(page: Page, subject: string) {
	await page.getByRole("button", { name: "Compose new email", exact: true }).click();
	const field = page.locator("[data-compose-sheet]").getByPlaceholder("Subject");
	await field.fill(subject);
	await expect.poll(() => draftsOf(), { timeout: 15_000 }).toContain(subject);
	return field;
}

async function draftsOf() {
	const response = await first.api!.get("/api/messages?status=draft&direction=outbound");
	expect(response.ok()).toBe(true);
	return JSON.stringify(await response.json());
}

async function sendDraft(page: Page) {
	const composer = page.locator("[data-compose-sheet]");
	const to = composer.getByLabel("To", { exact: true });
	await to.fill("receiver@e2e.test");
	await to.press("Enter");
	await composer.getByRole("textbox", { name: "Message body" }).fill("Held for a moment.");
	await composer.getByRole("button", { name: "Send", exact: true }).click();
}

/** The tab waits, its bar still counts, and the notice says what happens to the message. */
async function heldUnderCover(page: Page) {
	await expect(notice(page)).toBeVisible();
	await page.waitForTimeout(1_000);
	await expect(undoBar(page)).toHaveCount(1);
	await expect(notice(page)).toContainText("still goes out unless you go back");
}

/** Every text the notice ever shows, also one that was up for a moment. */
async function recordCover(page: Page) {
	const said: string[] = [];
	await page.exposeFunction("noteCover", (text: string) => void said.push(text));
	await page.evaluate(() =>
		new MutationObserver(() => {
			const cover = document.querySelector('[role="alertdialog"]');
			if (cover) (window as unknown as { noteCover: (text: string) => void }).noteCover(cover.textContent ?? "");
		}).observe(document.body, { childList: true, subtree: true, characterData: true }),
	);
	return said;
}

/** Nothing of the page can be seen, clicked or reached with the keyboard; the notice's buttons can. */
async function isCovered(page: Page) {
	const seen = await page.evaluate(() => {
		const dialog = document.querySelector('[role="alertdialog"]')!;
		const points = [0.02, 0.25, 0.5, 0.75, 0.98];
		const onTop = points.flatMap((x) =>
			points.map((y) => document.elementFromPoint(x * innerWidth, y * innerHeight)?.closest('[role="alertdialog"]')),
		);
		const own = getComputedStyle(dialog);
		return {
			covered: onTop.every((found) => found === dialog),
			fill: own.backgroundColor,
			faded: own.opacity,
		};
	});
	expect(seen.covered).toBe(true);
	expect(seen.fill).toMatch(/^rgb\(/);
	expect(seen.faded).toBe("1");
	const focused = new Set<string>();
	for (let press = 0; press < 6; press++) {
		await page.keyboard.press("Tab");
		focused.add(
			await page.evaluate(() => {
				const active = document.activeElement;
				if (!active || active === document.body) return "browser";
				return active.closest('[role="alertdialog"]') ? (active.textContent ?? "") : `page: ${active.outerHTML}`;
			}),
		);
	}
	expect([...focused].filter((name) => name.startsWith("page:"))).toEqual([]);
	expect([...focused]).toContain("Discard and continue");
}

test("Undo and Send now pressed after a switch keep the message's bar, and Undo is done on the way back", async ({
	page,
	context,
}) => {
	const subject = `Held ${token}`;
	await signInFirst(page);
	await openDraft(page, subject);
	await sendDraft(page);
	await expect(undoBar(page)).toBeVisible();

	// Send now is refused: the bar stays, and says nothing that is no longer true once the account is back.
	await halfFinishedSwitch(context);
	await undoBar(page).getByRole("button", { name: "Send now" }).click();
	await heldUnderCover(page);
	await goBack(page);
	await expect(notice(page)).toHaveCount(0);
	await expect(undoBar(page)).toBeVisible();

	await halfFinishedSwitch(context);
	await undoBar(page).getByRole("button", { name: "Undo" }).click();
	await heldUnderCover(page);
	await goBack(page);
	await expect(page.getByText("Sending undone")).toBeVisible();
	await expect(page.locator("[data-compose-sheet]").getByPlaceholder("Subject")).toHaveValue(subject);
	await expect(undoBar(page)).toHaveCount(0);
	expect(await draftsOf()).toContain(subject);
});

test("Undo of a docked reply pressed after a switch is done on the way back", async ({ page, context }) => {
	await signInFirst(page);
	await row(page).click();
	await page
		.getByRole("button", { name: /^Reply to / })
		.first()
		.click();
	const reply = page.locator('[data-compose-sheet="inline"]');
	const text = `Docked ${token}`;
	// Read-only until the reply's draft is there.
	await expect(reply.getByRole("textbox", { name: "Message body" })).toHaveAttribute("contenteditable", "true");
	await reply.getByRole("textbox", { name: "Message body" }).fill(text);
	await reply.getByRole("button", { name: "Send", exact: true }).click();
	await expect(undoBar(page)).toBeVisible();

	await halfFinishedSwitch(context);
	await undoBar(page).getByRole("button", { name: "Undo" }).click();
	await heldUnderCover(page);
	await goBack(page);
	await expect(page.getByText("Sending undone")).toBeVisible();
	await expect(reply.getByRole("textbox", { name: "Message body" })).toContainText(text);
	await expect(undoBar(page)).toHaveCount(0);
});

test("an undone docked reply keeps no bar, and the tab follows the next switch", async ({ page, context }) => {
	await signInFirst(page);
	await row(page).click();
	await page
		.getByRole("button", { name: /^Reply to / })
		.first()
		.click();
	const body = page.locator('[data-compose-sheet="inline"]').getByRole("textbox", { name: "Message body" });
	await expect(body).toHaveAttribute("contenteditable", "true");
	await body.fill(`Taken back ${token}`);
	await page.locator('[data-compose-sheet="inline"]').getByRole("button", { name: "Send", exact: true }).click();
	await expect(undoBar(page)).toBeVisible();

	// Its reader has gone, so the reply comes back in the floating composer.
	await page
		.getByRole("navigation", { name: "Kite" })
		.getByRole("link", { name: /^Starred\b/ })
		.click();
	await expect(page).toHaveURL(/\/starred$/);
	await undoBar(page).getByRole("button", { name: "Undo" }).click();
	const composer = page.locator('[data-compose-sheet="popup"]');
	await expect(composer.getByRole("textbox", { name: "Message body" })).toContainText(`Taken back ${token}`);
	// Asked once, without waiting: a bar that stayed behind would leave by itself after 30 seconds.
	expect(await undoBar(page).count()).toBe(0);
	await composer.getByRole("button", { name: "Delete draft" }).click();
	await expect(composer).toHaveCount(0);

	// Nothing unfinished is left here, so the tab is not kept back under the notice.
	const loaded = page.waitForEvent("load", { timeout: 10_000 });
	await halfFinishedSwitch(context);
	await page.evaluate(() => window.dispatchEvent(new Event("kite:auth-me-stale")));
	await loaded;
	await expect(page.getByRole("button", { name: "Open account menu" })).toContainText(second.username);
});

/** Signs the second account in as well, then uses the first one again. */
async function signInBoth(page: Page, context: BrowserContext) {
	await signInFirst(page);
	// Both accounts are signed in on this browser, the first one in use.
	await halfFinishedSwitch(context);
	const back = await context.request.post("/api/auth/switch", {
		headers: { Origin: BASE_URL },
		data: { userId: first.id },
	});
	expect(back.ok(), await back.text()).toBe(true);
	await page.reload();
	await expect(row(page)).toBeVisible({ timeout: 30_000 });
}

async function switchInMenu(page: Page) {
	await page.getByRole("button", { name: "Open account menu" }).click();
	await page.getByRole("button", { name: `${second.username}@${DOMAIN}` }).click();
	await expect.poll(() => page.evaluate((name) => localStorage.getItem(name), SESSION_KEY)).toBe(second.id);
}

test("a switch in the account menu leaves no bar of the account before it", async ({ page, context }) => {
	const subject = `Left behind ${token}`;
	await signInBoth(page, context);
	await openDraft(page, subject);
	await sendDraft(page);
	await expect(undoBar(page)).toContainText(subject);
	await switchInMenu(page);
	// Shorter than its undo window, which would hide a bar left behind.
	await expect(undoBar(page)).toHaveCount(0, { timeout: 3_000 });
});

test("a send answered after a switch in the account menu shows the new account no bar", async ({ page, context }) => {
	const subject = `Answered late ${token}`;
	await signInBoth(page, context);
	await openDraft(page, subject);
	let release = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	let accepted = () => {};
	const asked = new Promise<void>((resolve) => (accepted = resolve));
	await page.route("**/api/send", async (route) => {
		const response = await route.fetch();
		expect(response.ok()).toBe(true);
		accepted();
		await held;
		await route.fulfill({ response });
	});
	await sendDraft(page);
	await asked;
	await switchInMenu(page);
	const answered = page.waitForResponse("**/api/send");
	release();
	await answered;
	// Long enough for the bar to be drawn, and far shorter than its undo window, which would hide it again.
	await page.waitForTimeout(2_000);
	expect(await page.getByText(subject).count()).toBe(0);
	expect(await undoBar(page).count()).toBe(0);
});

test("a held message goes out when its time is up, and the tab then follows the switch", async ({ page, context }) => {
	await setSendingSettings(first.api!, { undoSeconds: 10 });
	try {
		const subject = `Goes out ${token}`;
		await signInFirst(page);
		await openDraft(page, subject);
		await sendDraft(page);
		await expect(undoBar(page)).toBeVisible();
		await halfFinishedSwitch(context);
		await undoBar(page).getByRole("button", { name: "Undo" }).click();
		await heldUnderCover(page);
		await waitForMessage(first.api!, subject, { status: "sent" });
		await expect(notice(page)).toHaveCount(0, { timeout: 30_000 });
		await expect(page.getByRole("button", { name: "Open account menu" })).toContainText(second.username);
	} finally {
		await setSendingSettings(first.api!, { undoSeconds: 30 });
	}
});

/** What became of a message is never known, and an Undo is answered only once `answer` is called. */
async function withoutAnswers(page: Page) {
	await page.route(/\/api\/messages\/msg_[^/]+\/status$/, () => new Promise(() => {}));
	const undo = { answer: () => {} };
	await page.route("**/api/send/undo", async (route) => {
		const response = await route.fetch();
		await new Promise<void>((resolve) => (undo.answer = resolve));
		await route.fulfill({ response });
	});
	return undo;
}
const mailChanged = (page: Page) => page.evaluate(() => window.dispatchEvent(new CustomEvent("kite:messages-changed")));

test("after the countdown the notice claims nothing about the message", async ({ page, context }) => {
	await setSendingSettings(first.api!, { undoSeconds: 5 });
	try {
		await signInFirst(page);
		await withoutAnswers(page);
		const said = await recordCover(page);
		await openDraft(page, `Counted down ${token}`);
		await sendDraft(page);
		await expect(undoBar(page)).toBeVisible();
		await expect(undoBar(page)).toHaveCount(0, { timeout: 10_000 });
		await halfFinishedSwitch(context);
		await mailChanged(page);
		await expect(page.getByRole("button", { name: "Open account menu" })).toContainText(second.username, {
			timeout: 30_000,
		});
		expect(said.join()).not.toMatch(/unfinished|still goes out/);
	} finally {
		await setSendingSettings(first.api!, { undoSeconds: 30 });
	}
});

test("an Undo still on its way after the countdown keeps the tab, without saying that the message goes out", async ({
	page,
	context,
}) => {
	await setSendingSettings(first.api!, { undoSeconds: 5 });
	try {
		await signInFirst(page);
		const undo = await withoutAnswers(page);
		await openDraft(page, `Under way ${token}`);
		await sendDraft(page);
		await undoBar(page).getByRole("button", { name: "Undo" }).click();
		await expect(page.getByText("Undoing…")).toBeVisible({ timeout: 10_000 });
		await halfFinishedSwitch(context);
		await mailChanged(page);
		await expect(notice(page)).toContainText("something unfinished");
		await expect(notice(page)).not.toContainText("still goes out");
		await goBack(page);
		await expect(notice(page)).toHaveCount(0);
		undo.answer();
		await expect(page.getByText("Sending undone")).toBeVisible();
	} finally {
		await setSendingSettings(first.api!, { undoSeconds: 30 });
	}
});

test("the save that finds the session ended is done after signing in again, without typing again", async ({
	page,
	context,
}) => {
	const subject = `Found out ${token}`;
	await signInFirst(page);
	const field = await openDraft(page, subject);
	await endSession(context);
	await field.fill(`${subject}, the last words`);
	await expect(notice(page)).toContainText("You are signed out");
	expect(await draftsOf()).not.toContain("the last words");
	const other = await context.newPage();
	await signInFirst(other);
	await expect(notice(page)).toHaveCount(0);
	await expect.poll(draftsOf, { timeout: 15_000 }).toContain(`${subject}, the last words`);

	// Also when the composer closes right after the last words, so nothing but that save is left.
	await endSession(context);
	await field.fill(`${subject}, the very end`);
	await page.locator("[data-compose-sheet]").getByRole("button", { name: "Close composer", exact: true }).click();
	await expect(page.locator("[data-compose-sheet]")).toHaveCount(0);
	await expect(notice(page)).toContainText("You are signed out");
	await other.goto("/login");
	await signInFirst(other);
	await expect(notice(page)).toHaveCount(0);
	await expect.poll(draftsOf, { timeout: 15_000 }).toContain(`${subject}, the very end`);
});

test("a session check that finds the session ended says so, and the notice goes once the user is back", async ({
	page,
	context,
}) => {
	const subject = `Checked ${token}`;
	await signInFirst(page);
	const field = await openDraft(page, subject);
	const cookies = await context.cookies();
	const checkSession = () => page.evaluate(() => window.dispatchEvent(new Event("kite:auth-me-stale")));

	// The server no longer knows the cookie, then does again: no tab writes the session key for that.
	await context.clearCookies();
	await checkSession();
	await expect(notice(page)).toContainText("You are signed out");
	await expect(notice(page)).not.toContainText("Another account");
	await context.addCookies(cookies);
	await checkSession();
	await expect(notice(page)).toHaveCount(0);
	expect(await page.evaluate((key) => localStorage.getItem(key), SESSION_KEY)).toBe(first.id);

	// Signing in again in another tab does the same.
	await context.clearCookies();
	await checkSession();
	await expect(notice(page)).toContainText("You are signed out");
	await signInFirst(await context.newPage());
	await expect(notice(page)).toHaveCount(0);
	await field.fill(`${subject}, saved`);
	await expect.poll(draftsOf, { timeout: 15_000 }).toContain(`${subject}, saved`);
});

test("a held tab never takes over the other account's layout, and loads its own when it is back", async ({
	page,
	context,
}) => {
	await signInFirst(page);
	await openDraft(page, `Layout ${token}`);
	const never = () => page.evaluate((key) => localStorage.getItem(key), NEVER_KEY);
	await expect.poll(never).toBe("de");
	const layouts: string[] = [];
	page.on("response", async (response) => {
		if (new URL(response.url()).pathname === "/api/settings/layout" && response.request().method() === "GET")
			layouts.push(`${response.status()} ${await response.text().catch(() => "")}`);
	});
	const comeBack = () =>
		page.evaluate(() => {
			const now = Date.now;
			Date.now = () => now() + 61_000;
			document.dispatchEvent(new Event("visibilitychange"));
			Date.now = now;
		});

	// Before the tab knows, and while it is held.
	await halfFinishedSwitch(context);
	await comeBack();
	await expect(notice(page)).toBeVisible();
	await comeBack();
	await page.waitForTimeout(1_000);
	expect(layouts.join()).not.toContain('"fr"');
	expect(await never()).toBe("de");

	// The other account's own tab wrote its layout into this browser meanwhile.
	await page.evaluate((key) => localStorage.setItem(key, "fr"), NEVER_KEY);
	await goBack(page);
	await expect(notice(page)).toHaveCount(0);
	await expect.poll(never).toBe("de");
});

test("after a sign-out in another tab unfinished work is kept under a cover, and saved text is no work", async ({
	page,
	context,
}) => {
	await signInFirst(page);
	const saved = await context.newPage();
	await saved.goto("/settings/account");
	const name = saved.getByLabel("Name", { exact: true });
	await name.fill(`Renamed ${token}`);
	await saved.getByRole("button", { name: "Save profile" }).click();
	await expect(saved.getByRole("button", { name: "Save profile" })).toBeDisabled();
	const typed = await context.newPage();
	await typed.goto("/settings/account");
	await typed.getByLabel("Name", { exact: true }).fill("Not saved yet");
	await openDraft(page, `Covered ${token}`);

	await endSession(context);
	const other = await context.newPage();
	await other.goto("/login");
	await other.evaluate((key) => localStorage.removeItem(key), SESSION_KEY);

	await expect(saved).toHaveURL(/\/login/, { timeout: 30_000 });
	for (const tab of [page, typed]) {
		await expect(notice(tab)).toContainText("You are signed out");
		await isCovered(tab);
	}
	await notice(typed).getByRole("button", { name: "Discard and continue" }).click();
	await expect(typed).toHaveURL(/\/login/, { timeout: 30_000 });
});

test("one stray 401 leaves every tab alone, and a session key that got lost comes back", async ({ page, context }) => {
	const subject = `Stray ${token}`;
	await signInFirst(page);
	const writing = await context.newPage();
	await writing.goto("/inbox");
	await expect(row(writing)).toBeVisible({ timeout: 30_000 });
	const field = await openDraft(writing, subject);
	const key = () => writing.evaluate((name) => localStorage.getItem(name), SESSION_KEY);

	let refused = 0;
	await page.route(
		(url) => url.pathname === "/api/messages",
		(route) => (refused++ === 0 ? route.fulfill({ status: 401, json: { error: "Unauthorized" } }) : route.fallback()),
	);
	await page.evaluate(() => window.dispatchEvent(new CustomEvent("kite:messages-changed")));
	// Refused once, asked for once more.
	await expect.poll(() => refused).toBeGreaterThanOrEqual(2);
	await page.waitForTimeout(1_000);
	await expect(page).toHaveURL(/\/inbox$/);
	await expect(row(page)).toBeVisible();
	expect(await key()).toBe(first.id);
	await expect(notice(writing)).toHaveCount(0);

	// The key goes missing although nobody signed out: the covered tab asks the server and puts it back.
	await writing.evaluate((name) => {
		localStorage.removeItem(name);
		window.dispatchEvent(new StorageEvent("storage", { key: name }));
	}, SESSION_KEY);
	await expect(notice(writing)).toHaveCount(0);
	expect(await key()).toBe(first.id);
	await field.fill(`${subject}, saved`);
	await expect.poll(draftsOf, { timeout: 15_000 }).toContain(`${subject}, saved`);
});

test("a page the person chose not to leave offers the notice's buttons again", async ({ page, context }) => {
	await signInFirst(page);
	// Stands in for whatever asks "Leave site?"; the browser only asks on a page that was used.
	await page.evaluate(() => window.addEventListener("beforeunload", (event) => event.preventDefault()));
	await row(page).click();
	await expect(page).toHaveURL(/\/inbox\/msg_/);
	const asked: string[] = [];
	page.on("dialog", (dialog) => {
		asked.push(dialog.type());
		void dialog.dismiss();
	});
	await halfFinishedSwitch(context);
	await page.evaluate(() => window.dispatchEvent(new CustomEvent("kite:messages-changed")));
	await expect(notice(page)).toContainText("Another account is signed in now");
	await expect(notice(page).getByRole("button", { name: "Discard and continue" })).toBeVisible();
	expect(asked).toEqual(["beforeunload"]);
	await goBack(page);
	await expect(notice(page)).toHaveCount(0);
	await expect(page).toHaveURL(/\/inbox\/msg_/);
	await expect(page.getByText("For the first user only.").first()).toBeVisible();
	// Nothing asks again by itself.
	expect(asked).toEqual(["beforeunload"]);
	page.removeAllListeners("dialog");
	page.on("dialog", (dialog) => void dialog.accept());
});

test("an idle tab whose reload is slow never says that something is unfinished", async ({ page, context }) => {
	await signInFirst(page);
	const said = await recordCover(page);
	let load: () => void = () => {};
	const held = new Promise<void>((resolve) => (load = resolve));
	await page.route(
		() => true,
		async (route) => {
			if (route.request().isNavigationRequest()) await held;
			await route.fallback();
		},
	);
	await halfFinishedSwitch(context);
	await page.evaluate(() => window.dispatchEvent(new CustomEvent("kite:messages-changed")));
	await expect.poll(() => said.join()).toContain("One moment…");
	// After five seconds the way out is offered, for a page that was stopped, without a word about unfinished work.
	await expect.poll(() => said.join()).toContain("Go back to");
	expect(said.join()).not.toContain("unfinished");
	load();
	await expect(page.getByRole("button", { name: "Open account menu" })).toContainText(second.username, {
		timeout: 30_000,
	});
	expect(said.join()).not.toContain("unfinished");
});
