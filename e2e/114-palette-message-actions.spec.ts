import { expect, test, type Page, type Request } from "@playwright/test";
import { useFakeProvider } from "./support/agent";
import { STORAGE_STATE, SUPPORT_ADDRESS } from "./support/constants";
import { startFakeModel } from "./support/fake-model";
import { SUMMARY_OVERVIEW } from "./support/fake-model-scenarios";
import { apiContext, deliverInbound, openMessage, uniqueToken } from "./support/helpers";
import { openPalette } from "./support/module-flows";

// The command palette as the home of what the menus hold: the open message's actions, the selection's actions and the
// display settings.

const palette = (page: Page) => page.getByRole("dialog", { name: "Command palette" });
const results = (page: Page) => page.getByRole("listbox", { name: "Results" });
const option = (page: Page, title: string | RegExp) =>
	results(page)
		.getByRole("option")
		.filter({ has: page.locator("[data-palette-title]").getByText(title, { exact: true }) });

async function deliver(labels: string[]): Promise<string[]> {
	const api = await apiContext(STORAGE_STATE);
	const subjects: string[] = [];
	for (const label of labels) {
		const subject = `${label} ${uniqueToken()}`;
		await deliverInbound(api, {
			from: `"Palette Sender" <palette@outside.test>`,
			to: SUPPORT_ADDRESS,
			headers: { "List-Unsubscribe": "<https://outside.test/unsubscribe>" },
			subject,
			text: `Body of ${label}.`,
		});
		subjects.push(subject);
	}
	await api.dispose();
	return subjects;
}

const row = (page: Page, subject: string) =>
	page.locator("[data-message-row]").filter({ has: page.getByText(subject, { exact: true }) });

async function run(page: Page, title: string) {
	await openPalette(page);
	await option(page, title).click();
	await expect(palette(page)).toHaveCount(0);
}

test("the open message's actions run from the palette", async ({ page }) => {
	const [subject] = await deliver(["Palette reader"]);
	await page.goto("/inbox");
	await openMessage(page, subject);
	await expect(page.getByRole("heading", { level: 1, name: subject })).toBeVisible();

	// Opening the palette asks for no folders; only the "Move to" page does.
	let folderRequests = 0;
	const countFolders = (request: Request) => {
		if (new URL(request.url()).pathname === "/api/folders") folderRequests += 1;
	};
	page.on("request", countFolders);
	await openPalette(page);
	await expect(page.getByRole("tab", { name: /^This message\b/ })).toBeVisible();
	await expect(results(page).getByRole("option").first()).toHaveAttribute("data-palette-item", "message:reply");
	await expect(option(page, "Archive").locator("kbd")).toHaveText(["E"]);
	for (const title of ["Forward", "Print", "Download PDF", "Block contact", "Report phishing", "Unsubscribe"])
		await expect(option(page, title), title).toBeVisible();
	expect(folderRequests).toBe(0);
	page.off("request", countFolders);
	await page.keyboard.press("Escape");

	await run(page, "Star");
	await openPalette(page);
	await expect(option(page, "Remove star")).toBeVisible();
	await page.keyboard.press("Escape");

	// A dialog the action opens keeps the focus the palette gave back.
	await run(page, "Show original");
	const original = page.getByRole("dialog", { name: "Original Message" });
	await expect(original).toBeVisible();
	await expect(original.locator(":focus")).toHaveCount(1);
	await page.keyboard.press("Escape");
	await expect(original).toHaveCount(0);

	await run(page, "Add a note");
	await expect(page.getByRole("textbox", { name: "Write a note" })).toBeFocused();

	// "Move to" lists its choices; Backspace in the empty box goes back to every command.
	const search = await openPalette(page);
	await expect(option(page, "Move to")).toHaveAccessibleName(/Opens a list of choices/);
	const folders = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/folders");
	await option(page, "Move to").click();
	await folders;
	await expect(option(page, "Trash")).toBeVisible();
	await expect(page.locator("[data-palette-announcement]")).toHaveText("Choices for Move to");
	await expect(option(page, "Reply")).toHaveCount(0);
	await page.keyboard.press("Backspace");
	await expect(option(page, "Reply")).toBeVisible();
	await expect(page.locator("[data-palette-announcement]")).toHaveText("Back to the commands");
	await search.fill("archive");
	await option(page, "Archive").click();
	await expect(row(page, subject)).toHaveCount(0);
});

test("snooze takes a preset from its own list, and Escape goes back before it closes", async ({ page }) => {
	const [subject] = await deliver(["Palette snooze"]);
	await page.goto("/inbox");
	await openMessage(page, subject);
	await expect(page.getByRole("heading", { level: 1, name: subject })).toBeVisible();

	await openPalette(page);
	await option(page, "Snooze").click();
	await expect(option(page, "Tomorrow")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(option(page, "Reply")).toBeVisible();
	await option(page, "Snooze").click();
	await option(page, "Tomorrow").click();
	await expect(palette(page)).toHaveCount(0);
	await expect(row(page, subject)).toHaveCount(0);
});

test("the new inbox design has the same commands, and Summarize runs from the palette", async ({ page }) => {
	const api = await apiContext(STORAGE_STATE);
	const fake = await startFakeModel();
	let restore: (() => Promise<void>) | undefined;
	try {
		restore = await useFakeProvider(api, fake);
		const [subject] = await deliver(["Palette glass"]);
		await page.goto("/inbox?inbox=glass");
		await openMessage(page, subject);
		await expect(page.getByRole("heading", { level: 1, name: subject })).toBeVisible();
		await openPalette(page);
		for (const title of ["Reply", "Archive", "Star", "Add a note", "Print", "Show original"])
			await expect(option(page, title), title).toBeVisible();
		// An open palette follows the reader, so the command appears once the reader knows AI can be used.
		await option(page, /^Summarize (message|conversation)$/).click();
		await expect(palette(page)).toHaveCount(0);
		await expect(page.getByText(SUMMARY_OVERVIEW)).toBeVisible();
	} finally {
		await restore?.();
		await fake.close();
		await api.dispose();
	}
});

test("checked rows get their own commands", async ({ page }) => {
	const [first, second] = await deliver(["Palette select A", "Palette select B"]);
	await page.goto("/inbox");
	for (const subject of [first, second]) {
		await expect(row(page, subject)).toBeVisible();
		await row(page, subject).getByRole("checkbox").click();
	}

	await openPalette(page);
	await expect(page.getByRole("tab", { name: /^Selected messages\b/ })).toBeVisible();
	await expect(results(page).getByRole("option").first()).toHaveAttribute("data-palette-item", "selection:markRead");
	await option(page, "Archive").click();
	await expect(row(page, first)).toHaveCount(0);
	await expect(row(page, second)).toHaveCount(0);

	await openPalette(page);
	await expect(page.getByRole("tab", { name: /^Selected messages\b/ })).toHaveCount(0);
});

test("display settings change from the palette and are all on Settings, Appearance", async ({ page }) => {
	await page.goto("/inbox");
	await expect(page.getByRole("button", { name: "Compose" })).toBeVisible();

	const search = await openPalette(page);
	await search.fill("compact");
	await option(page, "Density").click();
	await option(page, "Compact").click();
	await expect(page.locator("[data-density]")).toHaveAttribute("data-density", "compact");

	await page.goto("/settings/appearance");
	for (const name of ["Reading pane", "Density", "Direction", "Language"])
		await expect(page.getByRole("combobox", { name }), name).toBeVisible();
	await expect(page.getByRole("switch", { name: "New inbox design (preview)" })).toBeVisible();
	await expect(page.getByRole("combobox", { name: "Density" })).toContainText("Compact");

	// Put the account's layout back for the specs that follow.
	await openPalette(page);
	await option(page, "Density").click();
	await option(page, "Default").click();
	await expect(page.getByRole("combobox", { name: "Density" })).toContainText("Default");
});
