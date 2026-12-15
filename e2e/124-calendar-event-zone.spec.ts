import { expect, test } from "@playwright/test";

// Tokyo has no daylight saving time, so a block that moves below moved because of the series' own zone.
test.use({ timezoneId: "Asia/Tokyo" });

const series = (id: string, title: string, timeZone: string | null) => ({
	id,
	title,
	description: "",
	// Monday 1 March 2027, 09:00 in New York (EST), 23:00 in Tokyo. New York moves to EDT on 14 March.
	startsAt: "2027-03-01T14:00:00.000Z",
	endsAt: "2027-03-01T14:30:00.000Z",
	location: "",
	attendees: "",
	color: "blue",
	repeat: "weekly",
	repeatDays: "[]",
	repeatAnchorDay: null,
	repeatUntil: null,
	excludedOccurrences: "[]",
	timeZone,
});

test("a weekly series keeps its own zone's local time across a daylight saving change seen from another zone", async ({
	page,
}) => {
	await page.addInitScript(() => localStorage.setItem("kite-theme", "light"));
	await page.clock.install({ time: new Date("2027-03-01T00:00:00Z") });
	await page.route("**/api/calendar/events?*", (route) =>
		route.fulfill({
			json: {
				events: [
					series("new-york", "New York standup", "America/New_York"),
					// A series without a zone of its own repeats in the viewer's, as before.
					series("no-zone", "Zoneless standup", null),
				],
			},
		}),
	);
	const block = (title: string) => page.locator(`button[title^='${title}']`).last();

	await page.goto("/calendar?date=2027-03-08");
	await expect(block("New York standup · 11 PM")).toBeVisible();
	await expect(block("Zoneless standup · 11 PM")).toBeVisible();

	// After New York's change: still 09:00 there, so an hour earlier in Tokyo; the zoneless one stays put.
	await page.goto("/calendar?date=2027-03-15");
	await expect(block("New York standup · 10 PM")).toBeVisible();
	await expect(block("New York standup · 11 PM")).toHaveCount(0);
	await expect(block("Zoneless standup · 11 PM")).toBeVisible();
});
