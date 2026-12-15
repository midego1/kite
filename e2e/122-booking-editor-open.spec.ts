import { expect, test, type Page } from "@playwright/test";
import { suppressMailboxTour, waitForStartupScreen } from "./support/helpers";

// The Booking editor slides in two animation frames after it is asked for. However late those frames come (a heavy
// first paint, a slow device), the click must still open it, and a real close must still remove it. Nothing is saved.

async function openBookings(page: Page) {
	await suppressMailboxTour(page);
	await page.goto("/booking");
	await expect(page.getByRole("heading", { name: "Bookings" })).toBeVisible({ timeout: 60_000 });
	await expect(page.locator(".cal-booking-row").first()).toBeVisible();
	await waitForStartupScreen(page);
	return {
		newEvent: page.getByRole("button", { name: "New event" }),
		// A closed panel is hidden from the role lookup, so this finds the editor only while it is open.
		editor: page.getByRole("complementary", { name: "Event details" }),
		mounted: page.locator('aside[aria-label="Event details"]'),
		cancel: page.getByRole("button", { name: "Cancel", exact: true }),
	};
}

/** From here on every animation frame comes 400ms late, so the two the panel waits for outlast its close. */
async function slowFrames(page: Page) {
	await page.evaluate(() => {
		const frame = window.requestAnimationFrame.bind(window);
		window.requestAnimationFrame = (callback) => window.setTimeout(() => frame(callback), 400);
	});
}

test("one click opens the editor however late its frames come", async ({ page }) => {
	const { newEvent, editor, mounted, cancel } = await openBookings(page);
	await slowFrames(page);
	await newEvent.click();
	await expect(editor).toBeVisible();
	await cancel.click();
	await expect(mounted).toHaveCount(0);
});

test("asking again while the editor is open slides it in again", async ({ page }) => {
	const { newEvent, editor } = await openBookings(page);
	await newEvent.click();
	await expect(editor).toBeVisible();
	await slowFrames(page);
	await newEvent.click();
	// It closes and its width transition ends well before the frames that open it again.
	await expect(editor).toHaveCount(0);
	await expect(editor).toBeVisible();
});

test("an event type picked while the editor is closing opens it", async ({ page }) => {
	const { newEvent, editor, cancel } = await openBookings(page);
	await newEvent.click();
	await expect(editor).toBeVisible();
	await slowFrames(page);
	await cancel.click();
	await expect(editor).toHaveCount(0);
	// Dispatched, because a pointer would wait for the list to stop moving, which is when the close is already over.
	await page.locator(".cal-booking-row .cal-name").first().dispatchEvent("click");
	await expect(editor).toBeVisible();
});

test("closing removes the editor when no transition runs", async ({ page }) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	const { newEvent, editor, mounted, cancel } = await openBookings(page);
	await newEvent.click();
	await expect(editor).toBeVisible();
	await cancel.click();
	await expect(mounted).toHaveCount(0);
});
