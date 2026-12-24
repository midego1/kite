import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { STORAGE_STATE } from "../../e2e/support/constants";
import { apiContext, setSendingSettings } from "../../e2e/support/helpers";
import { OPENED } from "./demo-data";
import { mailRow, newStage, openFilm, settled, type Director, type Email } from "./demo-director";
import { DEMO_NOW, WARNING_MAIL, resetDemoState, seedForYou, seedHeroData, startDemoModel } from "./demo-hero-data";

// Records the README's short clips against the isolated, seeded e2e server, so only invented demo data appears: one
// recording per clip and theme into test-results/clip-<name>-<theme>, which encode-demo.mjs turns into an animated and a
// still WebP. Run it with `npm run demo:clips`; a plain `npm run screenshots` skips it. Everything is the real app; only
// the model that suggests answers for the For you clip is a stand-in.
const RECORD = process.env.KITE_RECORD_DEMO === "1";
/** Small enough that the text is still readable at the width a README gets, wide enough for list and reader. */
const SIZE = { width: 1152, height: 720 };
/** A little more than the 1600 px the clips are encoded at. */
const SCALE = 1.5;
const UNDO_SECONDS = 20;

// With this the screencast delivers every device pixel of the page, not one per CSS pixel.
test.use({ launchOptions: { args: ["--font-render-hinting=none", `--force-device-scale-factor=${SCALE}`] } });

type Clip = {
	name: string;
	/** Where the clip starts; it is opened and settled before the first frame. */
	path: string;
	preferences?: Record<string, string>;
	/** The clock runs instead of standing still at lunchtime, for a countdown. */
	clockRuns?: boolean;
	before?: () => Promise<void>;
	/** What the page does before the first frame. */
	ready?: (page: Page) => Promise<void>;
	play: (director: Director) => Promise<void>;
};

const OPENED_EMAIL: Email = { subject: OPENED.subject, words: /Happy to pair/ };

/** Where the pointer enters a For you row: an open preview covers the rows below it, except for this edge. */
const ROW_EDGE = { x: 12, y: 18 };

/** The For you card's rows, top to bottom, with something only their loaded preview has. */
const SUGGESTIONS = [
	["Verify your Wingtip account", "Not phishing"],
	["Offsite planning", "Accept"],
	["Can we move the kickoff", "Review draft"],
] as const;
const suggestion = (page: Page, subject: string) => page.locator("[data-for-you-card-entry]", { hasText: subject });
const preview = (page: Page) => page.locator("[data-suggestion-preview-popover]");

/** The preview is there with its buttons, and all of it is in the picture. */
async function previewShown(page: Page, button: string) {
	await expect(preview(page).getByRole("button", { name: button })).toBeVisible();
	await settled(page);
	await expect.poll(() => preview(page).evaluate((box) => box.scrollHeight - box.clientHeight)).toBeLessThanOrEqual(1);
}

const CLIPS: Clip[] = [
	{
		// Each mailbox is a tab over the list; the first one has them together.
		name: "tabs",
		path: "/inbox",
		// Room for all five tabs beside the reader.
		preferences: { "kite-column-width:message-list": "536", "kite-column-width-chosen:message-list": "1" },
		play: async (d) => {
			const { page } = d;
			const open = async (mailbox: string, rows: number, email: Email) => {
				const tabs = page.getByRole("tablist", { name: "Mailboxes", exact: true });
				await d.click(tabs.getByRole("tab", { name: new RegExp(`^${mailbox}`) }), 700, async () => {
					await expect(page.locator("[data-message-row]")).toHaveCount(rows);
					await settled(page);
				});
				await d.pause(700);
				await d.aim(mailRow(page, email.subject), 550);
				await d.openEmail(() => page.mouse.up(), email, 1500);
			};
			await d.caption("Every mailbox is a tab, and All has them together");
			await d.pause(1500);
			await open("Hello", 2, { subject: "Is there a plan for small teams?", words: /We are five people/ });
			await open("Team", 1, { subject: "Standup notes and who is on call", words: /Tom is on call/ });
		},
	},
	{
		// A reply goes out after a few seconds, and until then Undo brings it back as it was.
		name: "undo-send",
		path: "/inbox",
		clockRuns: true,
		play: async (d) => {
			const { page } = d;
			await d.openEmail(() => mailRow(page, OPENED.subject).click(), OPENED_EMAIL, 300);
			await d.caption("Reply where you read", "start");
			await d.pause(500);
			const body = page.getByRole("textbox", { name: "Message body" });
			const reply = page.locator(".glass-reader-bar").getByRole("button", { name: /^Reply/ });
			await d.click(reply, 600, () => expect(body).toHaveAttribute("contenteditable", "true"));
			await d.click(body, 450);
			await d.typeKeys("Hi Lena, great notes. Does Thursday at two work?");
			await d.pause(500);
			const send = page.locator("[data-compose-sheet]").getByRole("button", { name: "Send", exact: true });
			const bar = page.getByRole("status").filter({ hasText: /Sending in \d+s/ });
			const sent = async () => {
				// The server counts from its own time.
				await d.runClock(1, true);
				await expect(bar).toBeVisible();
			};
			await d.click(send, 600, sent);
			await d.caption("Changed your mind? Undo the send", "start");
			await d.glide(bar.getByRole("button", { name: "Undo" }), 900);
			await d.pause(700);
			await d.click(bar.getByRole("button", { name: "Undo" }), 100, async () => {
				await expect(body).toContainText("Thursday at two");
				await expect(bar).toHaveCount(0);
			});
			await d.pause(900);
			await d.offCamera(async () => {
				await body.click();
				await page.keyboard.press("Control+End");
			});
			await d.typeKeys(" Friday is fine too.");
			await d.pause(400);
			await d.click(send, 600, sent);
			await d.pause(1500);
			d.film.end();
			// Taken back once more after the film, so nothing is ever sent.
			await bar.getByRole("button", { name: "Undo" }).click();
			await expect(body).toContainText("Friday is fine too");
		},
	},
	{
		// The list, search and the command palette without the mouse.
		name: "keyboard",
		path: "/inbox",
		play: async (d) => {
			const { page } = d;
			await d.caption("`J` and `K` move through the list");
			await d.pause(700);
			for (const key of ["j", "j", "j", "k"]) {
				await page.keyboard.press(key);
				await d.pause(330);
			}
			await d.caption("`Enter` opens the email");
			await d.pause(500);
			const email = { subject: WARNING_MAIL.subject, words: /payroll records/ };
			await d.openEmail(() => page.keyboard.press("Enter"), email, 1300);
			await d.caption("`/` searches your mail");
			const search = page.locator("[data-search-field]");
			await d.offCamera(async () => {
				await page.keyboard.press("/");
				await expect(search).toBeFocused();
			});
			await d.pause(300);
			await d.typeKeys("from:sofia launch");
			await d.offCamera(async () => {
				await page.keyboard.press("Enter");
				await expect(page.locator("[data-message-row]")).toHaveCount(1);
				await settled(page);
			});
			await d.pause(1300);
			await d.caption("`Ctrl` `K` finds everything else");
			const palette = page.getByRole("combobox", { name: "Search commands" });
			await d.offCamera(async () => {
				await page.keyboard.press("Control+k");
				await expect(palette).toBeFocused();
				await settled(page);
			});
			await d.pause(600);
			await d.typeKeys("open cal");
			await d.pause(1100);
			await d.offCamera(async () => {
				await page.keyboard.press("Enter");
				await expect(page.getByRole("button", { name: /Design review/ }).first()).toBeVisible();
				await settled(page);
			});
			await d.pause(1500);
		},
	},
	{
		// What automatic reading suggests, on the start page: nothing happens until you act.
		name: "for-you",
		path: "/inbox",
		before: seedForYou,
		// Each preview loads the first time it opens; after that it opens complete.
		ready: async (page) => {
			for (const [subject, button] of SUGGESTIONS) {
				await suggestion(page, subject).hover({ position: ROW_EDGE });
				await previewShown(page, button);
			}
			await page.mouse.move(1, 1);
			await expect(preview(page)).toHaveCount(0);
		},
		play: async (d) => {
			const { page } = d;
			const [warning, invite, reply] = SUGGESTIONS;
			const show = async ([subject, button]: (typeof SUGGESTIONS)[number]) => {
				const { width, height } = (await suggestion(page, subject).boundingBox())!;
				await d.glide(suggestion(page, subject), 650, { x: ROW_EDGE.x / width, y: ROW_EDGE.y / height });
				await d.offCamera(() => previewShown(page, button));
				await d.film.still(`preview: ${subject}`, 1700);
			};
			await d.caption("For you: suggestions, never surprises", "start");
			await d.pause(900);
			await show(warning);
			await show(invite);
			await d.caption("A drafted reply waits for you to send it", "start");
			await show(reply);
			await d.click(preview(page).getByRole("button", { name: "Review draft" }), 700, async () => {
				await expect(page.getByRole("textbox", { name: "Message body" })).toContainText("Wednesday");
				await settled(page);
			});
			await d.pause(2000);
		},
	},
];

test.describe("README clips", () => {
	test.skip(!RECORD, "Set KITE_RECORD_DEMO=1 (npm run demo:clips) to record the clips");
	let restoreModel: (() => Promise<void>) | undefined;
	let api: APIRequestContext;

	test.beforeAll(async () => {
		await seedHeroData();
		restoreModel = await startDemoModel();
		api = await apiContext(STORAGE_STATE);
		await setSendingSettings(api, { previewEnabled: false, undoSeconds: UNDO_SECONDS });
	});
	test.afterAll(async () => {
		await setSendingSettings(api, { previewEnabled: false, undoSeconds: 0 });
		await api.dispose();
		await restoreModel?.();
	});

	for (const clip of CLIPS) {
		for (const theme of ["light", "dark"] as const) {
			test(`${clip.name} (${theme})`, async ({ browser }) => {
				await resetDemoState();
				await clip.before?.();
				const { path, preferences } = clip;
				const options = { theme, size: SIZE, scale: SCALE, preferences, now: clip.clockRuns ? undefined : DEMO_NOW };
				// Under `vite dev` a route compiles on its first visit; one visit before keeps that out of the film.
				const warm = await newStage(browser, options);
				for (const route of new Set([path, "/calendar"])) {
					await warm.goto(route);
					await settled(warm);
				}
				await warm.context().close();
				const director = await openFilm(browser, `clip-${clip.name}-${theme}`, options);
				const { page, film } = director;
				try {
					await page.goto(path);
					await settled(page);
					await clip.ready?.(page);
					await director.parkPointer();
					await film.start({ width: SIZE.width * SCALE, height: SIZE.height * SCALE });
					await clip.play(director);
					film.end();
				} finally {
					// A failed run still leaves its frames and manifest behind, to see where it went wrong.
					await film.stop();
					await page.context().close();
				}
			});
		}
	}
});
