import { chromium, type Browser } from "@playwright/test";

/**
 * What Chromium reports when an observer's callback resizes something it has already reported in this frame. The rest
 * is delivered in the next frame: nothing failed and no code threw. (Older versions said "loop limit exceeded".)
 */
export const RESIZE_OBSERVER_NOTICE = "ResizeObserver loop completed with undelivered notifications.";

/** Runs in the page before its own scripts, so this listener comes before the dev server's. */
function dropNotice(notice: string) {
	window.addEventListener(
		"error",
		(event) => {
			// The browser's own notice carries no error object; anything thrown does, whatever its text.
			if (event.message === notice && !event.error) event.stopImmediatePropagation();
		},
		true,
	);
}

function dropNoticeInContexts(browser: Browser): Browser {
	const newContext = browser.newContext.bind(browser);
	browser.newContext = async (options) => {
		const context = await newContext(options);
		await context.addInitScript(dropNotice, RESIZE_OBSERVER_NOTICE);
		return context;
	};
	return browser;
}

const installed = Symbol.for("kite.e2e.resizeObserverNotice");

/**
 * Keeps that one notice from raising the dev server's error overlay, which covers the page for the rest of a test.
 * Every other script error, rejection and build error still raises it. playwright.config.ts calls this, and Playwright
 * loads the config in every worker, so it holds for the `page` fixture and for contexts and pages a spec opens itself.
 */
export function ignoreResizeObserverNotice() {
	const browserType = chromium as typeof chromium & { [installed]?: true };
	if (browserType[installed]) return;
	browserType[installed] = true;
	const launch = chromium.launch.bind(chromium);
	chromium.launch = async (options) => dropNoticeInContexts(await launch(options));
}
