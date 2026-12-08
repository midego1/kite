import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { ADMIN, DOMAIN, STORAGE_STATE } from "./support/constants";
import { apiContext, apiSignIn, signIn, signInFromOwnAddress, uniqueToken, waitForHydration } from "./support/helpers";

const PASSWORD = "mailbox-tour-password-1";

/**
 * The shared `signIn` helper dismisses the mailbox tour before it ever signs in, so every other spec that
 * signs in as a fresh account does not run into it. This test is about the tour itself, so it signs in the
 * same way `signIn` does but without that step, to see the real first-login state.
 */
async function signInWithoutDismissingTour(page: Page, email: string, password: string): Promise<void> {
	await signInFromOwnAddress(page);
	await page.goto("/login");
	await waitForHydration(page);
	await page.getByLabel("Email").fill(email);
	await page.getByLabel("Password").fill(password);
	await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

async function createMailboxUser(username: string): Promise<string> {
	const api = await apiContext(STORAGE_STATE);
	const { domains } = (await (await api.get("/api/domains")).json()) as { domains: { id: string; hostname: string }[] };
	const domainId = domains.find((domain) => domain.hostname === DOMAIN)!.id;
	const response = await api.post("/api/accounts", { data: { username, domainId, password: PASSWORD, role: "user" } });
	expect(response.ok(), await response.text()).toBe(true);
	await api.dispose();
	return `${username}@${DOMAIN}`;
}

async function layoutFor(api: APIRequestContext): Promise<{ mailboxTourDismissed?: boolean }> {
	const response = await api.get("/api/settings/layout");
	expect(response.ok()).toBe(true);
	const data = (await response.json()) as { layout: { mailboxTourDismissed?: boolean } | null };
	return data.layout ?? {};
}

test.describe("the mailbox tour", () => {
	// A fresh browser: the default storage state is the suite's own owner, already signed in and past the tour.
	test.use({ storageState: { cookies: [], origins: [] } });

	test("a second user's first login opens it, skip ends it for good, and it replays from Help & about", async ({
		page,
	}) => {
		const email = await createMailboxUser(`tour${uniqueToken()}`);
		await signInWithoutDismissingTour(page, email, PASSWORD);
		await expect(page).toHaveURL(/\/inbox/);

		const dialog = page.getByTestId("mailbox-tour");
		await expect(dialog).toBeVisible();
		await expect(dialog.getByText("Welcome to your mailbox")).toBeVisible();

		await dialog.getByRole("button", { name: "Skip tour" }).click();
		await expect(dialog).toBeHidden();

		const api = await apiSignIn(email, PASSWORD);
		// The dialog closes as soon as it fires the save, not once the save lands.
		await expect.poll(async () => (await layoutFor(api)).mailboxTourDismissed).toBe(true);

		// Dismissed for good: a reload does not bring it back on its own.
		await page.reload();
		await expect(page.getByTestId("mailbox-tour")).toHaveCount(0);

		// Replaying it from Settings, Help & about does not change the saved choice.
		await page.goto("/settings/about");
		await page.getByRole("button", { name: "Start tour" }).click();
		await expect(dialog).toBeVisible();
		await expect(dialog.getByText("Welcome to your mailbox")).toBeVisible();

		for (const step of ["Screener", "For you", "Not phishing and trusted senders", "Conversation view"]) {
			await dialog.getByRole("button", { name: "Next" }).click();
			await expect(dialog.getByRole("heading", { name: step })).toBeVisible();
		}
		await dialog.getByRole("button", { name: "Done" }).click();
		await expect(dialog).toBeHidden();
		expect((await layoutFor(api)).mailboxTourDismissed).toBe(true);
		await api.dispose();
	});

	test("the owner never sees it, and Help & about offers no replay", async ({ page }) => {
		await signIn(page, ADMIN.email, ADMIN.password);
		await expect(page).toHaveURL(/\/inbox/);
		await expect(page.getByTestId("mailbox-tour")).toHaveCount(0);
		await page.goto("/settings/about");
		await expect(page.getByRole("button", { name: "Show shortcuts" })).toBeVisible();
		await expect(page.getByRole("button", { name: "Start tour" })).toHaveCount(0);
	});

	test("the For you step is left out while the assistant is off for the install", async ({ page }) => {
		const admin = await apiContext(STORAGE_STATE);
		const off = await admin.put("/api/admin/agent", { data: { enabled: false } });
		expect(off.ok(), await off.text()).toBe(true);
		try {
			const email = await createMailboxUser(`tournoai${uniqueToken()}`);
			await signInWithoutDismissingTour(page, email, PASSWORD);
			await expect(page).toHaveURL(/\/inbox/);

			const dialog = page.getByTestId("mailbox-tour");
			await expect(dialog).toBeVisible();
			await expect(dialog.getByText("Welcome to your mailbox")).toBeVisible();

			for (const step of ["Screener", "Not phishing and trusted senders", "Conversation view"]) {
				await dialog.getByRole("button", { name: "Next" }).click();
				await expect(dialog.getByRole("heading", { name: step })).toBeVisible();
			}
			await expect(dialog.getByRole("heading", { name: "For you" })).toHaveCount(0);
			await dialog.getByRole("button", { name: "Done" }).click();
			await expect(dialog).toBeHidden();
		} finally {
			const on = await admin.put("/api/admin/agent", { data: { enabled: true } });
			expect(on.ok(), await on.text()).toBe(true);
			await admin.dispose();
		}
	});
});
