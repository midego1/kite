import { expect, test, type APIRequestContext, type Browser, type Locator, type Page } from "@playwright/test";
import { createSignedInAccount } from "./support/auto-read";
import { BASE_URL, STORAGE_STATE } from "./support/constants";
import { contrastBetween, expectNightText } from "./support/contrast";
import { apiContext, suppressMailboxTour, uniqueToken } from "./support/helpers";
import { chooseOption } from "./support/select";

// Calendar and Booking in the glass design: what only these pages draw, and their main flows from end to end (create,
// edit, drag, resize, delete, a series, the keyboard, the date picker, a booking and its public page), then that the
// classic design has none of it.

test.describe.configure({ mode: "serial" });
test.use({ timezoneId: "UTC" });

/** The hour rows of the time grid, in pixels. */
const HOUR = 36;
// A week well ahead, so no event in it is past. Sunday the 7th starts it.
const WEEK = "/calendar?date=2027-03-10";

let user: Awaited<ReturnType<typeof createSignedInAccount>>;
let storageState: Awaited<ReturnType<APIRequestContext["storageState"]>>;

test.beforeAll(async () => {
	test.setTimeout(300_000);
	const admin = await apiContext(STORAGE_STATE);
	user = await createSignedInAccount(admin, `gc${uniqueToken("glasscal").slice(-8)}`);
	await admin.dispose();
	storageState = await user.api.storageState();
});

test.afterAll(async () => {
	await user?.api.dispose();
});

async function openPage(
	browser: Browser,
	{ width = 1440, height = 900, phone = false, design = "glass" as "glass" | "classic" } = {},
): Promise<{ page: Page; errors: string[] }> {
	const context = await browser.newContext({
		storageState,
		viewport: { width, height },
		timezoneId: "UTC",
		...(phone ? { isMobile: true, hasTouch: true } : {}),
	});
	// The account's choice wins over the browser's, so both are set.
	const saved = await user.api.patch("/api/settings/layout", { data: { layout: { inboxDesign: design } } });
	expect(saved.ok(), await saved.text()).toBe(true);
	// The light theme in both, so the colours below are those of the design.
	await context.addInitScript((value) => {
		localStorage.setItem("kite-inbox-design", value);
		localStorage.setItem("kite-theme", "light");
	}, design);
	const page = await context.newPage();
	await suppressMailboxTour(page);
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	return { page, errors };
}

const style = (locator: Locator, property: string) =>
	locator.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);

/** The WCAG contrast of an element's text on its own fill, whatever colour space the styles are written in. */
const contrast = (locator: Locator) =>
	locator.evaluate((element) => {
		const luminance = (color: string) => {
			const context = document.createElement("canvas").getContext("2d")!;
			context.fillStyle = color;
			context.fillRect(0, 0, 1, 1);
			const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map((value) => {
				const part = value / 255;
				return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
			});
			return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
		};
		const { color, backgroundColor } = getComputedStyle(element);
		const [dark, light] = [luminance(color), luminance(backgroundColor)].sort((a, b) => a - b);
		return (light! + 0.05) / (dark! + 0.05);
	});

const block = (page: Page, title: string) => page.locator(`button.cal-event[title^="${title} ·"]`).first();
/** The day columns of the week, Sunday first. */
const column = (page: Page, index: number) => page.locator(".cal-column").nth(index);
const editor = (page: Page, name: "Create event" | "Edit event") => page.getByRole("dialog", { name });

async function stored(title: string) {
	const response = await user.api.get("/api/calendar/events?start=2027-03-01T00:00:00Z&end=2027-04-01T00:00:00Z");
	const { events } = (await response.json()) as {
		events: { title: string; startsAt: string; endsAt: string; repeat: string }[];
	};
	return events.find((event) => event.title === title);
}

async function openWeek(page: Page) {
	await page.goto(WEEK);
	await expect(page.getByRole("button", { name: "New event" })).toBeVisible({ timeout: 60_000 });
	await expect(page.locator(".cal-column")).toHaveCount(7);
	await expect(page.locator("[data-startup-status]")).toHaveCount(0, { timeout: 30_000 });
}

async function createEvent(page: Page, title: string, from: string, to: string, repeat?: string) {
	await page.getByRole("button", { name: "New event" }).click();
	const dialog = editor(page, "Create event");
	// Wait for the dialog to finish opening: a list opened while it still grows is measured twice in one frame, and the
	// browser's notice about that puts the dev server's error overlay over the page.
	await dialog.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
	await dialog.getByLabel("Event name").fill(title);
	await dialog.getByLabel("From date and time").fill(from);
	await dialog.getByLabel("To date and time").fill(to);
	if (repeat) await chooseOption(dialog.getByRole("combobox", { name: "Repeat" }), repeat);
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect(dialog).toHaveCount(0);
}

test("an event is created, edited, moved, resized and deleted in glass", async ({ browser }) => {
	test.setTimeout(180_000);
	const { page, errors } = await openPage(browser);
	await openWeek(page);
	await expect(page.locator("html")).toHaveAttribute("data-design", "glass");

	await createEvent(page, "Planning", "2027-03-10T09:00", "2027-03-10T10:00");
	const planning = block(page, "Planning");
	await expect(planning).toBeVisible();
	// A wash of the event's colour with the page's ink, not the classic solid fill with white text.
	expect(await style(planning, "color")).not.toBe("rgb(255, 255, 255)");
	expect(await style(planning, "background-color")).not.toBe(await style(planning, "color"));
	expect(await style(page.locator(".cal-grid-head"), "border-bottom-width")).toBe("1px");

	await planning.click();
	const dialog = editor(page, "Edit event");
	// The whole date and time shows in its field, in the wider font too.
	for (const name of ["From date and time", "To date and time"]) {
		const clipped = await dialog.getByLabel(name).evaluate((input) => input.scrollWidth - input.clientWidth);
		expect(clipped, name).toBeLessThanOrEqual(1);
	}
	await dialog.getByLabel("Event name").fill("Roadmap");
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect(dialog).toHaveCount(0);
	await expect(block(page, "Roadmap")).toBeVisible();

	// Dragged from Wednesday to Thursday, two hours later.
	const box = (await column(page, 4).boundingBox())!;
	await block(page, "Roadmap").dragTo(column(page, 4), {
		sourcePosition: { x: 30, y: HOUR / 2 },
		targetPosition: { x: box.width / 2, y: 11.5 * HOUR },
	});
	await expect.poll(async () => (await stored("Roadmap"))?.startsAt).toBe("2027-03-11T11:00:00.000Z");
	await expect(page.locator("[data-drag-preview]")).toHaveCount(0);

	// The end pulled down by an hour.
	const handle = page.getByRole("button", { name: "Resize end of Roadmap" });
	const grip = (await handle.boundingBox())!;
	await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
	await page.mouse.down();
	// The new end is where the pointer is: the line of 1 PM.
	const top = (await column(page, 4).boundingBox())!.y;
	await page.mouse.move(grip.x + grip.width / 2, top + 13 * HOUR, { steps: 6 });
	await expect(page.locator("[data-drag-preview]")).toHaveCount(1);
	// The new time reads on its own label, which keeps a fill while the rest of the block takes the page's ink.
	expect(await contrast(page.locator("[data-drag-preview] > span").first())).toBeGreaterThanOrEqual(4.5);
	await page.mouse.up();
	await expect.poll(async () => (await stored("Roadmap"))?.endsAt).toBe("2027-03-11T13:00:00.000Z");

	// A move the server refuses is put back where it was.
	await page.route("**/api/calendar/events/*", (route) =>
		route.request().method() === "PATCH" ? route.fulfill({ status: 500, json: {} }) : route.continue(),
	);
	const before = await block(page, "Roadmap").getAttribute("title");
	await block(page, "Roadmap").dragTo(column(page, 1), {
		sourcePosition: { x: 30, y: HOUR / 2 },
		targetPosition: { x: box.width / 2, y: 9.5 * HOUR },
	});
	await expect(page.getByText("Could not update the event time. Please try again.")).toBeVisible();
	await expect(block(page, "Roadmap")).toHaveAttribute("title", before!);
	await expect(column(page, 4).locator("button.cal-event")).toHaveCount(1);
	await page.unroute("**/api/calendar/events/*");

	await block(page, "Roadmap").click();
	await editor(page, "Edit event").getByRole("button", { name: "Delete" }).click();
	await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
	await expect(page.locator("button.cal-event")).toHaveCount(0);
	expect(await stored("Roadmap")).toBeUndefined();
	expect(errors).toEqual([]);
});

test("a weekly series shows in the next week too, and deleting it removes what is to come", async ({ browser }) => {
	test.setTimeout(120_000);
	const { page, errors } = await openPage(browser);
	await openWeek(page);
	await createEvent(page, "Stand-up", "2027-03-10T08:00", "2027-03-10T09:00", "weekly");
	await expect(block(page, "Stand-up")).toBeVisible();
	await page.getByRole("button", { name: "Next week" }).click();
	await expect(page.getByRole("button", { name: "Add event on 3/17/27" })).toBeVisible();
	await expect(block(page, "Stand-up")).toBeVisible();
	await block(page, "Stand-up").click();
	await editor(page, "Edit event").getByRole("button", { name: "Delete" }).click();
	const confirm = page.getByRole("alertdialog");
	await expect(confirm).toContainText("Delete future occurrences from now?");
	await confirm.getByRole("button", { name: "Delete" }).click();
	await expect(page.locator("button.cal-event")).toHaveCount(0);
	expect(errors).toEqual([]);
});

test("a delete still going blocks the calendar after its dialog is closed", async ({ browser }) => {
	test.setTimeout(120_000);
	const { page, errors } = await openPage(browser);
	await openWeek(page);
	await createEvent(page, "Handover", "2027-03-09T09:00", "2027-03-09T10:00");
	let release = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	await page.route("**/api/calendar/events/*", async (route) => {
		if (route.request().method() === "DELETE") await held;
		await route.continue();
	});
	await block(page, "Handover").click();
	await editor(page, "Edit event").getByRole("button", { name: "Delete" }).click();
	await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
	await editor(page, "Edit event").getByRole("button", { name: "Close event editor" }).click();
	await expect(editor(page, "Edit event")).toHaveCount(0);
	await expect(page.getByRole("button", { name: "New event" })).toBeDisabled();
	await expect(block(page, "Handover")).toHaveAttribute("draggable", "false");
	release();
	await expect(page.locator("button.cal-event")).toHaveCount(0);
	await expect(page.getByRole("button", { name: "New event" })).toBeEnabled();
	expect(errors).toEqual([]);
});

test("the keyboard opens the editor and the date picker, and the month view is in glass", async ({ browser }) => {
	test.setTimeout(120_000);
	const { page, errors } = await openPage(browser);
	await openWeek(page);
	await createEvent(page, "Review", "2027-03-10T14:00", "2027-03-10T15:00");

	await block(page, "Review").focus();
	await page.keyboard.press("Enter");
	await expect(editor(page, "Edit event")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(editor(page, "Edit event")).toHaveCount(0);

	const title = page.getByRole("button", { name: "March 2027" });
	await title.focus();
	await page.keyboard.press("Enter");
	const picker = page.getByRole("dialog", { name: "Choose a calendar date" });
	await expect(picker.getByRole("button", { name: "Wednesday, March 10, 2027" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(picker).toHaveCount(0);
	await expect(title).toBeFocused();

	await page.keyboard.press("Enter");
	await picker.getByRole("button", { name: "Next month" }).click();
	await picker.getByRole("button", { name: "Thursday, April 15, 2027" }).click();
	await expect(picker).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Add event on 4/15/27" })).toBeVisible();

	await page.goto(WEEK);
	await chooseOption(page.getByRole("combobox", { name: "Calendar view" }), "month");
	const month = page.locator('[aria-label="Monthly calendar"]');
	const chip = month.getByRole("button", { name: /Review/ });
	await expect(chip).toBeVisible();
	expect(await style(chip, "color")).not.toBe("rgb(255, 255, 255)");
	expect(await style(month.locator(".cal-month-day").first(), "border-bottom-color")).not.toBe("rgba(0, 0, 0, 0)");
	expect(errors).toEqual([]);
});

test("a booking is made, changed and offered signed out", async ({ browser }) => {
	test.setTimeout(150_000);
	const { page, errors } = await openPage(browser);
	await page.goto("/booking");
	await expect(page.getByRole("heading", { name: "Bookings" })).toBeVisible({ timeout: 60_000 });
	await page.getByRole("button", { name: "New event" }).click();
	const details = page.getByRole("complementary", { name: "Event details" });
	await details.getByRole("button", { name: "New meeting" }).click();
	await details.getByRole("textbox", { name: "Meeting name" }).fill("Intro call");
	await page.keyboard.press("Enter");
	await details.getByRole("button", { name: "Create" }).click();
	const row = page.locator(".cal-booking-row").filter({ hasText: "Intro call" });
	await expect(row).toBeVisible();

	await row.getByRole("button", { name: "Intro call", exact: true }).click();
	await details.getByRole("button", { name: "Availability" }).click();
	const saturday = details.getByRole("button", { name: "Saturday" });
	const pressed = await saturday.getAttribute("aria-pressed");
	await saturday.click();
	await expect(saturday).toHaveAttribute("aria-pressed", pressed === "true" ? "false" : "true");
	await details.getByRole("button", { name: "Save changes" }).click();

	await row.getByRole("button", { name: "More options for Intro call" }).click();
	await expect(row.getByRole("button", { name: "Turn off" })).toBeVisible();
	await expect(row.getByRole("button", { name: "Delete" })).toBeVisible();

	const { username, events } = (await (await user.api.get("/api/booking")).json()) as {
		username: string;
		events: { name: string; slug: string }[];
	};
	const slug = events.find((event) => event.name === "Intro call")!.slug;
	const visitor = await browser.newContext({ baseURL: BASE_URL, storageState: { cookies: [], origins: [] } });
	try {
		const open = await visitor.newPage();
		await open.goto(`/c/${username}/${slug}`);
		await expect(open.getByRole("combobox", { name: "Time zone" })).toBeVisible({ timeout: 60_000 });
		await expect(open.locator("[data-glass-scope]")).toHaveCount(1);
	} finally {
		await visitor.close();
	}
	expect(errors).toEqual([]);
});

test("at night events and the editor are light ink on dark fills", async ({ browser }) => {
	test.setTimeout(120_000);
	const { page, errors } = await openPage(browser);
	await page.context().addInitScript(() => localStorage.setItem("kite-theme", "dark"));
	await openWeek(page);
	// Made by the keyboard test above.
	const review = block(page, "Review");
	await expectNightText(review);
	expect(await contrastBetween(review)).toBeGreaterThanOrEqual(4.5);
	await expectNightText(page.locator(".cal-hour").nth(1));
	await review.click();
	const name = editor(page, "Edit event").getByLabel("Event name");
	await expectNightText(name);
	await page.keyboard.press("Escape");
	expect(errors).toEqual([]);
});

test("a language switch redraws the hour labels", async ({ browser }) => {
	test.setTimeout(120_000);
	const { page, errors } = await openPage(browser, { design: "classic" });
	await openWeek(page);
	const hour = page.locator(".cal-hour").nth(13);
	await expect(hour).toHaveText("1 PM");
	// As when another tab chooses Dutch: the page stays and takes the new language.
	await page.evaluate(() => {
		localStorage.setItem("kite-interface-language", "nl");
		window.dispatchEvent(new StorageEvent("storage", { key: "kite-interface-language" }));
	});
	await expect(page.locator("html")).toHaveAttribute("lang", "nl");
	await expect(hour).toHaveText("13");
	await page.evaluate(() => localStorage.removeItem("kite-interface-language"));
	expect(errors).toEqual([]);
});

test("a save still going does not hold the next event's editor", async ({ browser }) => {
	test.setTimeout(120_000);
	const { page, errors } = await openPage(browser);
	await openWeek(page);
	await createEvent(page, "Agenda", "2027-03-12T09:00", "2027-03-12T10:00");
	let release = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	await page.route("**/api/calendar/events/*", async (route) => {
		if (route.request().method() === "PATCH") await held;
		await route.continue();
	});
	await block(page, "Agenda").click();
	const dialog = editor(page, "Edit event");
	await dialog.getByLabel("Event name").fill("Minutes");
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect(dialog.getByRole("button", { name: "Saving..." })).toBeDisabled();
	// The same dialog takes another event while the save is out, as a link or the palette opens one over it.
	await block(page, "Review").dispatchEvent("click");
	await expect(dialog.getByLabel("Event name")).toHaveValue("Review");
	await expect(dialog.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
	await expect(dialog.getByRole("button", { name: "Close event editor" })).toBeEnabled();
	release();
	// The answer belongs to the other event: this one's editor stays.
	await expect(block(page, "Minutes")).toBeVisible();
	await expect(dialog.getByLabel("Event name")).toHaveValue("Review");
	expect(errors).toEqual([]);
});

test("the grid stays held until the last of two overlapping saves has ended", async ({ browser }) => {
	test.setTimeout(120_000);
	const { page, errors } = await openPage(browser);
	await openWeek(page);
	await createEvent(page, "Alpha", "2027-03-11T09:00", "2027-03-11T10:00");
	await createEvent(page, "Beta", "2027-03-11T13:00", "2027-03-11T14:00");
	// Each PATCH waits for its own release, in the order the saves started.
	const releases: Array<() => void> = [];
	await page.route("**/api/calendar/events/*", async (route) => {
		if (route.request().method() === "PATCH") await new Promise<void>((resolve) => releases.push(resolve));
		await route.continue();
	});
	await block(page, "Alpha").click();
	const dialog = editor(page, "Edit event");
	await dialog.getByLabel("Event name").fill("Alpha two");
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect(dialog.getByRole("button", { name: "Saving..." })).toBeDisabled();
	// Another event opens in the same dialog while the first save is out, and is saved too.
	await block(page, "Beta").dispatchEvent("click");
	await expect(dialog.getByLabel("Event name")).toHaveValue("Beta");
	await dialog.getByLabel("Event name").fill("Beta two");
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect.poll(() => releases.length).toBe(2);
	releases[0]();
	await expect(block(page, "Alpha two")).toBeVisible();
	// The first save has ended, the second has not: dragging stays off.
	await expect(block(page, "Alpha two")).toHaveAttribute("draggable", "false");
	releases[1]();
	await expect(block(page, "Beta two")).toBeVisible();
	await expect(block(page, "Beta two")).toHaveAttribute("draggable", "true");
	expect(errors).toEqual([]);
});

test("a delete still going and a save in the next editor hold the grid until both end", async ({ browser }) => {
	test.setTimeout(120_000);
	const { page, errors } = await openPage(browser);
	await openWeek(page);
	await createEvent(page, "Gamma", "2027-03-12T09:00", "2027-03-12T10:00");
	await createEvent(page, "Delta", "2027-03-12T13:00", "2027-03-12T14:00");
	let releaseDelete = () => {};
	let releaseSave = () => {};
	const heldDelete = new Promise<void>((resolve) => (releaseDelete = resolve));
	const heldSave = new Promise<void>((resolve) => (releaseSave = resolve));
	await page.route("**/api/calendar/events/*", async (route) => {
		const method = route.request().method();
		if (method === "DELETE") await heldDelete;
		if (method === "PATCH") await heldSave;
		await route.continue();
	});
	await block(page, "Gamma").click();
	await editor(page, "Edit event").getByRole("button", { name: "Delete" }).click();
	await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
	// The dialog closes while the delete is out, so its editor is gone before the next one opens.
	await editor(page, "Edit event").getByRole("button", { name: "Close event editor" }).click();
	await expect(editor(page, "Edit event")).toHaveCount(0);
	await block(page, "Delta").click();
	const dialog = editor(page, "Edit event");
	await dialog.getByLabel("Event name").fill("Delta two");
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect(dialog.getByRole("button", { name: "Saving..." })).toBeDisabled();
	releaseDelete();
	await expect(block(page, "Gamma")).toHaveCount(0);
	// The delete has ended, the save has not: the grid stays held.
	await expect(page.getByRole("button", { name: "New event" })).toBeDisabled();
	await expect(block(page, "Delta")).toHaveAttribute("draggable", "false");
	releaseSave();
	await expect(block(page, "Delta two")).toBeVisible();
	await expect(page.getByRole("button", { name: "New event" })).toBeEnabled();
	await expect(block(page, "Delta two")).toHaveAttribute("draggable", "true");
	expect(errors).toEqual([]);
});

test("a booking save still going does not hold or close the editor opened next", async ({ browser }) => {
	test.setTimeout(120_000);
	const { page, errors } = await openPage(browser);
	await page.goto("/booking");
	await expect(page.getByRole("heading", { name: "Bookings" })).toBeVisible({ timeout: 60_000 });
	let release = () => {};
	const held = new Promise<void>((resolve) => (release = resolve));
	// Held, then answered here, so nothing is saved for the other tests.
	await page.route("**/api/booking", async (route) => {
		if (route.request().method() !== "POST") return route.continue();
		await held;
		await route.fulfill({ status: 400, json: { error: "Stopped by the e2e test" } });
	});
	const details = page.getByRole("complementary", { name: "Event details" });
	await page.getByRole("button", { name: "New event" }).click();
	await details.getByRole("button", { name: "Create" }).click();
	await expect(details.getByRole("button", { name: "Saving…" })).toBeDisabled();
	await page.getByRole("button", { name: "New event" }).click();
	await expect(details.getByRole("button", { name: "Create" })).toBeEnabled();
	release();
	await expect(page.getByText("Stopped by the e2e test")).toBeVisible();
	await expect(details.getByRole("button", { name: "Create" })).toBeEnabled();
	expect(errors).toEqual([]);
});

test("on a phone the pages fit, and the upcoming events open as a sheet", async ({ browser }) => {
	test.setTimeout(120_000);
	const { page, errors } = await openPage(browser, { width: 390, height: 844, phone: true });
	for (const path of ["/calendar?date=2027-03-10", "/booking"]) {
		await page.goto(path);
		await expect(page.getByRole("button", { name: "Upcoming events" })).toBeVisible({ timeout: 60_000 });
		expect(await page.evaluate(() => document.documentElement.scrollWidth), path).toBeLessThanOrEqual(390);
	}
	await page.goto("/calendar?date=2027-03-10");
	await page.getByRole("button", { name: "Upcoming events" }).click();
	await expect(page.getByRole("dialog").locator("[data-upcoming-events]")).toBeVisible();
	expect(errors).toEqual([]);
});

test("the classic design keeps its own look", async ({ browser }) => {
	const { page, errors } = await openPage(browser, { design: "classic" });
	await openWeek(page);
	await expect(page.locator("html")).not.toHaveAttribute("data-design", /.*/);
	const review = block(page, "Review");
	await expect(review).toHaveCSS("color", "rgb(255, 255, 255)");
	expect(errors).toEqual([]);
});
