import type { Page } from "@playwright/test";

/** The reader's "More actions", opened: Reply all, Forward, the read mark, Move to, Report spam and the rest. */
export async function openReaderMore(page: Page) {
	await page.locator(".reader-toolbar").getByRole("button", { name: "More actions" }).click();
	return page.getByRole("dialog", { name: "More actions" });
}

/** Report spam in the reader's menu is a group with spam and phishing inside; this asks for one of the two. */
export async function chooseReaderReport(page: Page, kind: "Report as spam" | "Report phishing" = "Report as spam") {
	const menu = await openReaderMore(page);
	await menu.getByRole("button", { name: "Report spam", exact: true }).click();
	await menu.getByRole("button", { name: kind, exact: true }).click();
}
