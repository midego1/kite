import { readFileSync } from "node:fs";
import { expect, test, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { createSignedInAccount } from "./support/auto-read";
import { STORAGE_STATE } from "./support/constants";
import { apiContext, deliverInbound, suppressMailboxTour, uniqueToken, waitForStartupScreen } from "./support/helpers";
import { turnScreenerOff } from "./support/screener";

// Forward in the glass reader's toolbar: a button after Reply wherever the row has room, else in More actions, and never
// in both. The words of the tools go before any tool does, in every language.

test.describe.configure({ mode: "serial" });

const LANGUAGES = ["en", "nl", "ar"] as const;
type Language = (typeof LANGUAGES)[number];
const catalogs = Object.fromEntries(
	(["nl", "ar"] as const).map((language) => [
		language,
		JSON.parse(readFileSync(`src/locales/${language}.json`, "utf8")) as Record<string, string>,
	]),
);
const say = (language: Language, key: string) => (language === "en" ? key : catalogs[language]![key]!);

let user: Awaited<ReturnType<typeof createSignedInAccount>>;
let storageState: Awaited<ReturnType<APIRequestContext["storageState"]>>;
let subject: string;
let messageId: string;

test.beforeAll(async () => {
	test.setTimeout(300_000);
	const token = uniqueToken("fwd");
	subject = `Drawings ${token}`;
	const admin = await apiContext(STORAGE_STATE);
	user = await createSignedInAccount(admin, `fw${token.slice(-8)}`);
	const { domains } = (await (await admin.get("/api/domains")).json()) as { domains: { id: string }[] };
	// Side by side needs more than one mailbox.
	const created = await admin.post("/api/mailboxes", {
		data: { domainId: domains[0]!.id, localPart: `second${token}`, ownerUserId: user.id },
	});
	expect(created.ok(), await created.text()).toBe(true);
	await admin.dispose();
	const { mailboxes } = (await (await user.api.get("/api/mailboxes")).json()) as {
		mailboxes: { id: string; localPart: string; hostname: string }[];
	};
	for (const mailbox of mailboxes) await turnScreenerOff(user.api, mailbox.id);
	const home = mailboxes.find((mailbox) => mailbox.id === user.mailboxId)!;
	const stored = await deliverInbound(user.api, {
		from: `"Outside Sender" <sender@outside.test>`,
		to: `${home.localPart}@${home.hostname}`,
		subject,
		text: "The drawings are ready.",
	});
	messageId = stored.id;
	storageState = await user.api.storageState();
});

test.afterAll(async () => {
	await user?.api.dispose();
});

async function openMessageAt(
	browser: Browser,
	options: { width: number; view?: "list" | "lanes"; language?: Language; design?: string; phone?: boolean },
) {
	const { width, view = "list", language = "en", design = "glass", phone = false } = options;
	const context = await browser.newContext({
		storageState,
		viewport: { width, height: 900 },
		...(phone ? { isMobile: true, hasTouch: true } : {}),
	});
	// This browser's own choices only: nothing is saved to the account.
	await context.addInitScript((chosen) => {
		localStorage.setItem("kite-layout-sync", "off");
		localStorage.setItem("kite-interface-language", chosen);
	}, language);
	const page = await context.newPage();
	await suppressMailboxTour(page);
	await page.goto(`/inbox/${messageId}?inbox=${design}&view=${view}`);
	await expect(page.getByRole("heading", { level: 1, name: subject })).toBeVisible({ timeout: 60_000 });
	await waitForStartupScreen(page);
	await expect(page.locator("html")).toHaveAttribute("lang", language);
	return page;
}

const toolbar = (page: Page) => page.locator(".reader-toolbar");

/** The toolbar as drawn: its buttons in reading order, and whatever is cut off or lies over something else. */
function readRow(page: Page) {
	return toolbar(page).evaluate((root) => {
		const row = root.parentElement!;
		const edge = row.getBoundingClientRect();
		const mirrored = getComputedStyle(root).direction === "rtl";
		const shown = (element: Element) => getComputedStyle(element).visibility !== "hidden";
		const buttons = [...root.querySelectorAll("button")].filter(shown);
		const problems: string[] = [];
		// What shares the row: the tools, the counter, and previous and next.
		const parts = [...row.querySelectorAll("button, .glass-reader-position")]
			.filter((part) => shown(part) && part.getBoundingClientRect().width > 1)
			.map((part) => ({
				name: part.getAttribute("aria-label") ?? part.textContent ?? "?",
				box: part.getBoundingClientRect(),
			}))
			.sort((a, b) => (mirrored ? b.box.right - a.box.right : a.box.left - b.box.left));
		for (const [index, { name, box }] of parts.entries()) {
			if (box.left < edge.left - 0.5 || box.right > edge.right + 0.5) problems.push(`${name} leaves the row`);
			const before = parts[index - 1];
			if (!before) continue;
			const overlap = mirrored ? box.right - before.box.left : before.box.right - box.left;
			if (overlap > 0.5) problems.push(`${name} lies over ${before.name}`);
		}
		const words = buttons.map((button) => {
			const label = button.querySelector<HTMLElement>(".glass-tool-label");
			if (!label || label.offsetWidth <= 1) return null;
			const text = label.getBoundingClientRect();
			const own = button.getBoundingClientRect();
			if (text.left < own.left || text.right > own.right) problems.push(`"${label.textContent}" is cut off`);
			return label.textContent;
		});
		return { names: buttons.map((button) => button.getAttribute("aria-label")), words, problems };
	});
}

/** Forward is in one place: straight after Reply, or in More actions. */
async function expectOneForward(page: Page, language: Language, place: "word" | "icon" | "menu", context: string) {
	const forward = say(language, "Forward");
	await expect(async () => {
		const row = await readRow(page);
		expect(row.problems, context).toEqual([]);
		expect(row.names[0], context).toBe(say(language, "Reply (r)"));
		expect(row.names.indexOf(forward), context).toBe(place === "menu" ? -1 : 1);
		if (place !== "menu") expect(row.words[1], context).toBe(place === "word" ? forward : null);
	}).toPass({ timeout: 10_000 });
	await toolbar(page)
		.getByRole("button", { name: say(language, "More actions"), exact: true })
		.click();
	const menu = page.getByRole("dialog", { name: say(language, "More actions") });
	await expect(menu.getByRole("button", { name: say(language, "All commands"), exact: true })).toBeVisible();
	await expect(menu.getByRole("button", { name: forward, exact: true }), context).toHaveCount(place === "menu" ? 1 : 0);
	await page.keyboard.press("Escape");
	await expect(menu).toHaveCount(0);
}

for (const language of LANGUAGES) {
	test(`one Forward and nothing cut off at every width (${language})`, async ({ browser }) => {
		test.setTimeout(180_000);
		// One window made narrower and wider again, so the words also have to come back.
		const list = await openMessageAt(browser, { width: 1440, language });
		for (const [width, place] of [
			[1440, "word"],
			[1210, "icon"],
			[1024, "icon"],
			[1440, "word"],
		] as const) {
			await list.setViewportSize({ width, height: 900 });
			await expectOneForward(list, language, place, `${language}, list, ${width}px`);
		}
		await list.context().close();

		// Beside the lanes the reader is a narrow column; under 1200px it has their place.
		const lanes = await openMessageAt(browser, { width: 1440, view: "lanes", language });
		for (const [width, place] of [
			[1440, "icon"],
			[1210, "menu"],
			[1024, "word"],
		] as const) {
			await lanes.setViewportSize({ width, height: 900 });
			await expectOneForward(lanes, language, place, `${language}, side by side, ${width}px`);
		}
		await lanes.context().close();

		// The phone's bar keeps its five places.
		const phone = await openMessageAt(browser, { width: 390, language, phone: true });
		await expectOneForward(phone, language, "menu", `${language}, phone`);
		expect((await readRow(phone)).names).toHaveLength(5);
		await phone.context().close();
	});
}

test("words go before tools do: long Dutch words shorten from the end of the row", async ({ browser }) => {
	const page = await openMessageAt(browser, { width: 1440, language: "nl" });
	await expect
		.poll(async () => (await readRow(page)).words)
		.toEqual(["Beantwoorden", "Doorsturen", "Archiveren", null, null, null]);
	// Without its word a tool still says its name.
	await expect(toolbar(page).getByRole("button", { name: "Uitstellen", exact: true })).toBeVisible();
	await page.context().close();
});

test("Forward opens a forward from the button, the f key and the menu", async ({ browser }) => {
	test.setTimeout(120_000);
	const forwarded = (page: Page) =>
		expect(page.getByRole("region", { name: "Compose message" }).getByLabel("Subject")).toHaveValue(`Fwd: ${subject}`);
	const wide = await openMessageAt(browser, { width: 1440 });
	const button = toolbar(wide).getByRole("button", { name: "Forward", exact: true });
	await button.hover();
	await expect(wide.getByRole("tooltip")).toHaveText("Forward");
	await button.click();
	await forwarded(wide);
	await wide.context().close();

	const keyed = await openMessageAt(browser, { width: 1440 });
	await keyed.keyboard.press("f");
	await forwarded(keyed);
	await keyed.context().close();

	const narrow = await openMessageAt(browser, { width: 1210, view: "lanes" });
	await expect.poll(async () => (await readRow(narrow)).names).not.toContain("Forward");
	await toolbar(narrow).getByRole("button", { name: "More actions" }).click();
	await narrow
		.getByRole("dialog", { name: "More actions" })
		.getByRole("button", { name: "Forward", exact: true })
		.click();
	await forwarded(narrow);
	await narrow.context().close();
});

test("the classic toolbar has no Forward of its own", async ({ browser }) => {
	const page = await openMessageAt(browser, { width: 1440, design: "classic" });
	await expect
		.poll(async () => (await readRow(page)).names)
		.toEqual(["Reply (r)", "Archive (e)", "Move to trash (#)", "Snooze", "More actions"]);
	await toolbar(page).getByRole("button", { name: "More actions" }).click();
	await expect(
		page.getByRole("dialog", { name: "More actions" }).getByRole("button", { name: "Forward", exact: true }),
	).toBeVisible();
	await page.context().close();
});

test("a forward says which files of the original are no longer stored", async ({ browser }) => {
	const page = await openMessageAt(browser, { width: 1440 });
	// Losing an object needs the bucket itself (tests/draft-files-complete.test.mjs does that): only the answer is changed.
	await page.route("**/api/drafts", async (route) => {
		const response = await route.fetch();
		const { draft } = (await response.json()) as { draft: { id: string } };
		await route.fulfill({ response, json: { draft: { ...draft, missingAttachments: ["plan.pdf"] } } });
	});
	await toolbar(page).getByRole("button", { name: "Forward", exact: true }).click();
	await expect(page.getByText("Not in this forward, because they are no longer stored: plan.pdf")).toBeVisible();
	await page.context().close();
});
