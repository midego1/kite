import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Browser } from "@playwright/test";
import { OPENED, THREAD } from "./demo-data";
import { mailRow, newStage, openFilm, settled, type Director } from "./demo-director";
import {
	DRIVE_UPLOAD,
	DEMO_NOW,
	WARNING_MAIL,
	WRITE_REQUEST,
	mockConnectedAccounts,
	resetDemoState,
	seedHeroData,
	startDemoModel,
} from "./demo-hero-data";

// Records the README's feature tour against the isolated, seeded e2e server, so only invented demo data appears.
// Run it with `npm run demo:record`; a plain `npm run screenshots` skips it. The tour is played in light and
// ends with the switch to dark; the README's shorter clips are in clips.capture.ts. The scenes are the real app in the
// new inbox design; only the connected accounts list and the model answers are stand-ins.
const RECORD = process.env.KITE_RECORD_DEMO === "1";
const VIEWPORT = { width: 1280, height: 800 };

let restoreModel: (() => Promise<void>) | undefined;

test.describe("demo recording", () => {
	test.skip(!RECORD, "Set KITE_RECORD_DEMO=1 (npm run demo:record) to record the demo");
	test.beforeAll(async () => {
		await seedHeroData();
		restoreModel = await startDemoModel();
	});
	test.afterAll(async () => {
		await restoreModel?.();
	});

	test("the README tour", async ({ browser }) => {
		test.setTimeout(1_800_000);
		await resetDemoState();
		await warmUp(browser);
		const director = await openFilm(browser, "demo-tour", { theme: "light", size: VIEWPORT, now: DEMO_NOW });
		try {
			await scenes(director);
		} finally {
			// A failed run still leaves its frames and manifest behind, to see where it went wrong.
			await director.film.stop();
			await director.page.context().close();
		}
	});
});

const THREAD_ROW = `Re: ${THREAD[0]!.subject}`;

/** Under `vite dev` every route compiles on its first visit; visiting them once keeps that out of the film. */
async function warmUp(browser: Browser) {
	const page = await newStage(browser, { theme: "light", size: VIEWPORT, scale: 1, now: DEMO_NOW });
	for (const route of ["/calendar", "/drive", "/settings/connected-accounts", "/inbox"]) {
		await page.goto(route);
		await expect(page.getByRole("main").first()).toBeVisible({ timeout: 240_000 });
		await page.waitForLoadState("networkidle");
	}
	await mailRow(page, OPENED.subject).click();
	await expect(page.getByTestId("reader-mailbox")).toBeVisible({ timeout: 120_000 });
	await page.locator(".glass-reader-bar").getByRole("button", { name: /^Reply/ }).click();
	await expect(page.getByRole("textbox", { name: "Message body" })).toBeVisible({ timeout: 120_000 });
	await page.context().close();
	await resetDemoState();
}

/** The film's Drive upload: big enough for the progress to show, filler bytes. */
function uploadFile() {
	const file = path.resolve("test-results", "demo-upload", DRIVE_UPLOAD);
	mkdirSync(path.dirname(file), { recursive: true });
	if (!existsSync(file)) writeFileSync(file, Buffer.alloc(24 * 1024 * 1024, 32));
	return file;
}

/** The scenes, in order. */
async function scenes(d: Director) {
	const { page, film } = d;
	const offCamera = d.offCamera.bind(d);
	const reader = page.getByRole("main");

	// 1. The inbox: every mailbox in one list.
	await page.goto("/inbox");
	await expect(mailRow(page, THREAD_ROW)).toBeVisible({ timeout: 120_000 });
	await settled(page);
	await d.parkPointer();
	await film.start(VIEWPORT);
	await d.pause(300);
	await d.caption("Every mailbox on your domains, in one inbox");
	await d.glide(page.getByRole("tablist", { name: "Mailboxes", exact: true }), 800, { x: 0.5, y: 0.6 });
	await d.pause(600);
	await d.click(mailRow(page, THREAD_ROW), 700);
	await offCamera(async () => {
		await expect(page.getByTestId("reader-mailbox")).toBeVisible();
		await expect(page.getByTitle("Message body").first().contentFrame().getByText(/the tour is in/)).toBeVisible();
	});
	await d.pause(1300);
	await d.pause(600);

	// 2. The command palette.
	await d.caption("Every action is a Ctrl+K away");
	const search = page.getByRole("combobox", { name: "Search commands" });
	await page.keyboard.press("Control+k");
	await offCamera(() => expect(search).toBeVisible());
	await d.pause(1100);
	await d.type(search, "summ", 9);
	await d.pause(700);

	// 3. AI that helps when asked, and sends nothing by itself.
	await d.click(page.getByRole("option", { name: /^Summarize conversation/ }), 450);
	const summary = page.getByRole("region", { name: "AI summary" });
	await offCamera(() => expect(summary).toContainText("Next steps"));
	await d.caption("Summaries when you ask for them");
	await d.glide(summary, 600, { x: 0.45, y: 0.6 });
	await d.pause(1500);
	await d.pause(500);
	await d.click(page.locator(".glass-reader-bar").getByRole("button", { name: /^Reply/ }), 650);
	const body = page.getByRole("textbox", { name: "Message body" });
	await offCamera(() => expect(body).toHaveAttribute("contenteditable", "true"));
	await d.caption("AI drafts a reply. Only you send it.", "top");
	await d.click(page.getByRole("button", { name: "Write with Kite" }), 550);
	const panel = page.getByRole("dialog", { name: "Write with Kite" });
	const request = panel.getByLabel("What should this email say?");
	await offCamera(() => expect(request).toBeEditable());
	await d.type(request, WRITE_REQUEST);
	await d.click(panel.getByRole("button", { name: "Write", exact: true }), 400);
	await offCamera(() => expect(panel.getByRole("button", { name: "Insert", exact: true })).toBeVisible());
	await d.pause(1200);
	await d.click(panel.getByRole("button", { name: "Insert", exact: true }), 450);
	await offCamera(() => expect(body).toContainText("FAQ"));
	await d.pause(1500);
	// Closing keeps the reply as a draft.
	await d.click(page.getByRole("button", { name: "Close composer" }).filter({ visible: true }).first(), 450);
	await offCamera(() => expect(body).toHaveCount(0));

	// 4. A warning in plain words, and on to the next message.
	await d.caption("Risky mail says so, in plain words");
	await d.click(mailRow(page, WARNING_MAIL.subject), 600);
	const why = reader.getByRole("button", { name: "Why?" });
	await offCamera(() => expect(why).toBeVisible());
	await d.pause(700);
	await d.click(why, 600);
	await d.pause(1800);
	await d.pause(400);
	await d.click(page.locator(".reader-toolbar").getByRole("button", { name: /^Move to trash/ }), 600);
	await offCamera(() => expect(reader.getByRole("heading", { level: 1, name: WARNING_MAIL.subject })).toHaveCount(0));
	await d.pause(900);

	// 5. Calendar.
	await offCamera(async () => {
		await page.goto("/calendar");
		await expect(page.getByRole("button", { name: /Design review: onboarding/ }).first()).toBeVisible();
		await settled(page);
	});
	await d.caption("A calendar with booking pages, built in");
	await d.glide(page.getByRole("button", { name: /Customer call: Contoso/ }).first(), 800);
	await d.pause(1200);
	await d.pause(600);

	// 6. Drive.
	await offCamera(async () => {
		await page.goto("/drive");
		await expect(page.getByText("Launch plan.pdf").first()).toBeVisible();
		await settled(page);
	});
	await d.caption("Drive keeps your files next to your mail");
	const chooser = page.waitForEvent("filechooser");
	await d.click(page.getByRole("button", { name: "Upload files" }).filter({ visible: true }).first(), 650);
	// A file on disk is handed over by path; a buffer would be copied through the protocol for seconds.
	await offCamera(async () => (await chooser).setFiles(uploadFile()));
	await d.pause(1100);
	await offCamera(() =>
		expect(page.getByRole("region", { name: "Uploads" }).getByLabel("Uploaded")).toBeVisible({ timeout: 300_000 }),
	);
	await d.pause(900);
	await d.pause(400);

	// 7. Connected accounts.
	// Only from here on, so the stand-in accounts do not also show up in the inbox's menu.
	await mockConnectedAccounts(page);
	await offCamera(async () => {
		await page.goto("/settings/connected-accounts");
		await expect(page.getByText("demo.user@icloud.example").first()).toBeVisible({ timeout: 120_000 });
		await settled(page);
	});
	await d.caption("Bring your Gmail and iCloud along");
	await d.glide(page.getByText("demo.user@icloud.example").first(), 800);
	await d.pause(1800);

	// 8. Light and dark.
	await page.unroute("**/api/external-accounts");
	await offCamera(async () => {
		await page.goto("/inbox");
		await expect(mailRow(page, OPENED.subject)).toBeVisible({ timeout: 120_000 });
		await settled(page);
		await mailRow(page, OPENED.subject).click();
		await expect(page.getByTitle("Message body").contentFrame().getByText(/Happy to pair/)).toBeVisible();
		await settled(page);
	});
	await d.caption("Light or dark, as you like");
	await d.pause(800);
	await d.setTheme("dark");
	await d.pause(1500);
	await d.caption("Kite · open source mail on your own Cloudflare");
	await d.pause(2600);
}
