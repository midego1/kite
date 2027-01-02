import { expect, test, type Browser, type Page } from "@playwright/test";
import { STORAGE_STATE } from "./support/constants";
import { chooseFromPalette } from "./support/layout";

// The Language setting (ROADMAP milestone 1): Automatic takes Dutch and Japanese from the browser, Arabic needs a choice while it is
// an unreviewed draft, a choice is stored like the reading layout and a language's catalog is fetched only by someone reading
// it. Automatic direction follows the language, and public pages stay English and left to right.

const LANGUAGE_KEY = "kite-interface-language";
const SIDEBAR = "#kite-sidebar-panel";

/** A browser of its own, with the shared admin's account layout kept out of it (see e2e/74-layout-preferences). */
async function openBrowser(browser: Browser, locale: string, chosen?: string): Promise<Page> {
	const context = await browser.newContext({ locale, storageState: STORAGE_STATE });
	const page = await context.newPage();
	await page.addInitScript(
		([key, value]) => {
			localStorage.setItem("kite-layout-sync", "off");
			if (value && !localStorage.getItem(key!)) localStorage.setItem(key!, value);
		},
		[LANGUAGE_KEY, chosen ?? ""],
	);
	return page;
}

async function openInbox(page: Page) {
	await page.goto("/inbox");
	await expect(page.locator(SIDEBAR)).toBeVisible();
}

const nav = (page: Page, name: string) => page.locator(SIDEBAR).getByRole("link", { name, exact: true });

const expectHtml = async (page: Page, lang: string, dir: string) => {
	await expect(page.locator("html")).toHaveAttribute("lang", lang);
	await expect(page.locator("html")).toHaveAttribute("dir", dir);
};

test.describe("interface language", () => {
	test("switching to Dutch changes the shell at once and a reload keeps it", async ({ browser }) => {
		const page = await openBrowser(browser, "en-US");
		await openInbox(page);
		await expect(nav(page, "Sent")).toBeVisible();

		await chooseFromPalette(page, "language", "nl");
		await expect(nav(page, "Verzonden")).toBeVisible();
		await expect(nav(page, "Concepten")).toBeVisible();
		await expectHtml(page, "nl", "ltr");
		await expect(page.getByRole("textbox", { name: "Mail doorzoeken" })).toBeVisible();

		await page.reload();
		await expect(nav(page, "Verzonden")).toBeVisible();
		await expectHtml(page, "nl", "ltr");

		await chooseFromPalette(page, "language", "en");
		await expect(nav(page, "Sent")).toBeVisible();
		await expectHtml(page, "en", "ltr");
		await page.context().close();
	});

	test("Arabic translates and mirrors from the first frame, and an explicit direction wins", async ({ browser }) => {
		const page = await openBrowser(browser, "en-US");
		await openInbox(page);
		await chooseFromPalette(page, "language", "ar");
		await expect(nav(page, "المُرسَلة")).toBeVisible();
		await expectHtml(page, "ar", "rtl");
		const sidebar = await page.locator(SIDEBAR).boundingBox();
		expect(sidebar!.x).toBeGreaterThan(page.viewportSize()!.width / 2);

		await page.addInitScript(() => {
			const record = { atBody: null as string | null };
			(window as unknown as { __html: typeof record }).__html = record;
			const watch = new MutationObserver(() => {
				if (!document.body) return;
				record.atBody = `${document.documentElement.lang} ${document.documentElement.dir}`;
				watch.disconnect();
			});
			watch.observe(document, { childList: true, subtree: true });
		});
		await page.reload();
		await expect(nav(page, "المُرسَلة")).toBeVisible();
		await expectHtml(page, "ar", "rtl");
		const first = await page.evaluate(() => (window as unknown as { __html: { atBody: string } }).__html.atBody);
		expect(first).toBe("ar rtl");

		await chooseFromPalette(page, "direction", "ltr");
		await expectHtml(page, "ar", "ltr");
		await page.context().close();
	});

	test("Japanese translates when chosen, and a reload keeps it", async ({ browser }) => {
		const page = await openBrowser(browser, "en-US");
		await openInbox(page);
		await chooseFromPalette(page, "language", "ja");
		await expect(nav(page, "送信済み")).toBeVisible();
		await expect(nav(page, "下書き")).toBeVisible();
		await expectHtml(page, "ja", "ltr");

		await page.reload();
		await expect(nav(page, "送信済み")).toBeVisible();
		await expectHtml(page, "ja", "ltr");
		await page.context().close();
	});

	test("dates follow the language, and English keeps the browser's", async ({ browser }) => {
		const longDate = (locale: string) => new Intl.DateTimeFormat(locale, { month: "long" }).format(new Date());
		for (const [locale, chosen, expected] of [
			["en-US", "nl", longDate("nl")],
			["en-US", "ar", longDate("ar")],
			["de-DE", "en", longDate("de-DE")],
		] as const) {
			const page = await openBrowser(browser, locale, chosen);
			await openInbox(page);
			await expect(page.getByText(expected, { exact: false }).first()).toBeVisible();
			await page.context().close();
		}
	});

	test("Automatic takes Dutch and Japanese from the browser; Arabic and languages Kite lacks stay English", async ({
		browser,
	}) => {
		for (const [locale, sent, lang, dir] of [
			["nl-BE", "Verzonden", "nl", "ltr"],
			["ar-EG", "Sent", "en", "ltr"],
			["ja-JP", "送信済み", "ja", "ltr"],
			["he-IL", "Sent", "en", "ltr"],
			["fr-FR", "Sent", "en", "ltr"],
		] as const) {
			const page = await openBrowser(browser, locale);
			await openInbox(page);
			await expect(nav(page, sent)).toBeVisible();
			await expectHtml(page, lang, dir);
			await page.context().close();
		}
	});

	test("public pages stay English and left to right for someone who chose Arabic", async ({ browser }) => {
		const page = await openBrowser(browser, "ar-EG", "ar");
		for (const path of ["/d/no-such-link", "/book/no-such-user", "/"]) {
			await page.goto(path);
			await expectHtml(page, "en", "ltr");
		}
		await page.goto("/inbox");
		await expect(nav(page, "المُرسَلة")).toBeVisible();
		await expectHtml(page, "ar", "rtl");
		await page.context().close();

		const signedOut = await browser.newContext({ locale: "ar-EG", storageState: { cookies: [], origins: [] } });
		const login = await signedOut.newPage();
		await login.addInitScript((key) => localStorage.setItem(key, "ar"), LANGUAGE_KEY);
		await login.goto("/login");
		await expect(login.getByRole("button", { name: /sign in/i }).first()).toBeVisible();
		await expectHtml(login, "en", "ltr");
		await signedOut.close();
	});

	test("/ and the command center's Search reach the search field in Dutch, in both designs", async ({ browser }) => {
		for (const design of ["classic", "glass"]) {
			const page = await openBrowser(browser, "en-US", "nl");
			await page.addInitScript((value) => localStorage.setItem("kite-inbox-design", value), design);
			await page.goto("/inbox");
			const search = page.getByTestId("mail-search-panel").locator("input");
			// The glass list keeps its field behind a button until it is wanted.
			await expect(design === "classic" ? search : page.locator("[data-search-opener]")).toBeVisible();
			// The key does nothing until the account's shortcut setting has loaded.
			await expect(async () => {
				await page.keyboard.press("/");
				await expect(search).toBeFocused({ timeout: 500 });
			}).toPass();
			await expect(search).toHaveAttribute("placeholder", /^Mail doorzoeken/);
			await expect(search).toHaveValue("");
			if (design === "classic") {
				await search.blur();
				await page
					.getByTestId("reading-pane-empty")
					.getByRole("button", { name: /^Zoeken/ })
					.click();
				await expect(search).toBeFocused();
			}
			await page.context().close();
		}
	});

	test("English downloads no catalog, and an Arabic reader fetches only theirs", async ({ browser }) => {
		const catalogs = (urls: string[]) => urls.filter((url) => /locales[/_-]|\/(nl|ar)[-.][\w-]*\.js/.test(url));
		const english = await openBrowser(browser, "en-US");
		const englishUrls: string[] = [];
		english.on("request", (request) => englishUrls.push(request.url()));
		await openInbox(english);
		await expect(nav(english, "Sent")).toBeVisible();
		expect(catalogs(englishUrls)).toEqual([]);
		await english.context().close();

		const arabic = await openBrowser(browser, "en-US", "ar");
		const arabicUrls: string[] = [];
		arabic.on("request", (request) => arabicUrls.push(request.url()));
		await openInbox(arabic);
		await expect(nav(arabic, "المُرسَلة")).toBeVisible();
		expect(catalogs(arabicUrls).length).toBeGreaterThan(0);
		expect(catalogs(arabicUrls).filter((url) => url.includes("nl."))).toEqual([]);
		await arabic.context().close();
	});
});
