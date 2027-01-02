import { expect, type Locator, type Page } from "@playwright/test";

/** The list header's one menu: select mode, Refresh, List settings, the command palette and Empty Trash or Spam. */
export const listActionsButton = (scope: Page | Locator) => scope.getByRole("button", { name: "List actions" });

export async function openListActions(page: Page): Promise<Locator> {
	await listActionsButton(page).click();
	const menu = page.getByRole("menu", { name: "List actions" });
	await expect(menu).toBeVisible();
	return menu;
}

export async function chooseListAction(page: Page, name: string): Promise<void> {
	const menu = await openListActions(page);
	await menu.getByRole(name === "Select messages" ? "menuitemcheckbox" : "menuitem", { name, exact: true }).click();
}

export const selectAllCheckbox = (scope: Page | Locator) =>
	scope.getByRole("checkbox", { name: "Select all visible messages" });

/** "Select all" shows only while selecting, so this turns select mode on first. */
export async function selectAllVisible(page: Page): Promise<void> {
	const all = selectAllCheckbox(page);
	await expect(listActionsButton(page).or(all).first()).toBeVisible();
	if (!(await all.isVisible())) await chooseListAction(page, "Select messages");
	await all.check();
}

/** How much the folder holds and when it was checked, which the glass list says at the top of that menu. */
export async function countsNote(page: Page): Promise<string> {
	const menu = await openListActions(page);
	const note = await menu.locator("[data-counts-line]").textContent();
	await page.keyboard.press("Escape");
	await expect(menu).toHaveCount(0);
	return note ?? "";
}

/** The mail search field, which the glass list keeps behind its search button until it is wanted. */
export async function openMailSearch(page: Page): Promise<Locator> {
	const field = page.locator("[data-search-field]");
	const opener = page.locator("[data-search-opener]");
	await expect(field.or(opener).first()).toBeVisible();
	if (!(await field.isVisible())) await opener.click();
	await expect(field).toBeFocused();
	return field;
}
