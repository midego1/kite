// No "use client" and no React: the root layout (a Server Component) imports inboxDesignBootstrapScript as a string.

import { FONT_LINK_ATTRIBUTE } from "@/components/font-assets-utils";
import type { LayoutInboxDesign, LayoutInboxView } from "@/lib/preferences/layout-types";

export const INBOX_DESIGN_STORAGE_KEY = "kite-inbox-design";
export const INBOX_VIEW_STORAGE_KEY = "kite-inbox-view";
/**
 * The only face of the glass design that is preloaded (`glass.css`); the others load when text needs them.
 * @public Exercised by the unit tests.
 */
export const GLASS_FONT_PRELOAD = "/fonts/fira-sans/fira-sans-400-latin.woff2";

const DESIGNS: readonly LayoutInboxDesign[] = ["classic", "glass"];
const VIEWS: readonly LayoutInboxView[] = ["list", "lanes"];

/** The mail views: the redrawn list and reader, so `data-inbox` and `data-inbox-view` exist on these paths only. */
const MAIL_VIEW_PATH = /^\/(?:inbox|starred|snoozed|sent|drafts|archived|spam|trash|folders)(?:\/|$)/;

/**
 * Every signed-in page: its shell, shared controls and tokens are what the glass design covers
 * (`data-design="glass"`). Public pages are left out; they opt in with `data-glass-scope` (glass.css). A new route
 * group in the app shell adds its first segment here (`tests/inbox-design.test.mjs` walks `src/app` and fails without
 * it).
 */
const APP_PATH =
	/^\/(?:inbox|starred|snoozed|sent|drafts|archived|spam|trash|folders|screener|for-you|kite-activity|agent|compose|rules|import-export|calendar|booking|settings|drive|finance|admin|accounts|activity|ai-usage|alerts|api-keys|audit-logs|backups|branding|domains|general|mailboxes|modules|routing|storage|webhooks)(?:\/|$)/;

/**
 * The sign-in, setup, password reset and consent pages. A browser that has the glass design chosen draws their card in
 * it too (glass-auth.css), so it is also there after signing out. Kept apart from APP_PATH: they are not signed-in
 * pages, and without the choice they are the classic ones.
 */
const AUTH_PATH = /^\/(?:login|setup|forgot-password|reset-password|oauth)(?:\/|$)/;

/** Where `data-design` goes while the glass design is chosen. */
const DESIGN_PATH = new RegExp(`${APP_PATH.source}|${AUTH_PATH.source}`);

/** @public Exercised by the unit tests. */
export function isMailViewPath(pathname: string): boolean {
	return MAIL_VIEW_PATH.test(pathname);
}

/** @public Exercised by the unit tests. */
export function isAppPath(pathname: string): boolean {
	return APP_PATH.test(pathname);
}

/** What the address of this page load asked for (`?inbox=`, `?view=`), kept by the bootstrap script. */
type InboxUrlChoices = { design: LayoutInboxDesign | null; view: LayoutInboxView | null };
type InboxWindow = Window & { __kiteInboxUrl?: InboxUrlChoices };

function readItem(key: string): string | null {
	try {
		return localStorage.getItem(key);
	} catch {
		return null;
	}
}

/** The design chosen for this browser, whatever page is open: the address of this page load, else what is stored. */
export function readInboxDesignChoice(): LayoutInboxDesign {
	if (typeof window === "undefined") return "classic";
	const choice = (window as InboxWindow).__kiteInboxUrl?.design ?? readItem(INBOX_DESIGN_STORAGE_KEY);
	return choice === "glass" ? "glass" : "classic";
}

/** The view chosen for this browser, whatever page is open: the address of this page load, else what is stored. */
function readInboxViewChoice(): LayoutInboxView {
	if (typeof window === "undefined") return "list";
	const choice = (window as InboxWindow).__kiteInboxUrl?.view ?? readItem(INBOX_VIEW_STORAGE_KEY);
	return choice === "lanes" ? "lanes" : "list";
}

/**
 * Whether choosing one mailbox must also leave Side by side, which is the All mailboxes view: it would choose All
 * mailboxes again as soon as it showed. Read from the stored choice, not from <html>, because a mailbox is also
 * chosen on pages that carry no `data-inbox-view` (Settings, Admin).
 */
export function oneMailboxLeavesLanes(): boolean {
	return readInboxDesignChoice() === "glass" && readInboxViewChoice() === "lanes";
}

/**
 * Records a choice made in the interface for this browser. It also replaces what the address of this page load asked
 * for, which would otherwise keep winning until the page is reloaded.
 */
export function chooseInboxDesign(design: LayoutInboxDesign): void {
	const url = (window as InboxWindow).__kiteInboxUrl;
	if (url) url.design = null;
	try {
		localStorage.setItem(INBOX_DESIGN_STORAGE_KEY, design);
	} catch {
		// Blocked storage keeps the choice for this page load only.
		if (url) url.design = design;
	}
}

/**
 * Records the view chosen in the interface (List or Side by side) for this browser, replacing what the address of
 * this page load asked for, as `chooseInboxDesign` does.
 */
export function chooseInboxView(view: LayoutInboxView): void {
	const url = (window as InboxWindow).__kiteInboxUrl;
	if (url) url.view = null;
	try {
		localStorage.setItem(INBOX_VIEW_STORAGE_KEY, view);
	} catch {
		if (url) url.view = view;
	}
}

/**
 * Puts the stored choices on <html> again: after a navigation, after the account's layout arrived or another tab
 * changed them. The address of this page load still wins. In the glass design `data-design` is on every signed-in
 * page and the sign-in pages, and `data-inbox` with `data-inbox-view` on the mail views as well. The design follows
 * the theme: `.dark` selects its night variant (glass.css).
 */
export function applyStoredInboxDesign(pathname?: string): void {
	if (typeof document === "undefined") return;
	const root = document.documentElement;
	const path = pathname ?? window.location.pathname;
	const glass = readInboxDesignChoice() === "glass";
	if (glass && DESIGN_PATH.test(path)) root.setAttribute("data-design", "glass");
	else root.removeAttribute("data-design");
	if (glass && isMailViewPath(path)) {
		const url = (window as InboxWindow).__kiteInboxUrl;
		root.setAttribute("data-inbox", "glass");
		const view = url?.view ?? readItem(INBOX_VIEW_STORAGE_KEY);
		root.setAttribute("data-inbox-view", view === "lanes" ? "lanes" : "list");
	} else {
		root.removeAttribute("data-inbox");
		root.removeAttribute("data-inbox-view");
	}
}

/**
 * Runs in <head> before paint, after the appearance script (it reads `data-font`). `?inbox=glass` or `?inbox=classic`
 * is also remembered for this browser; `?view=` only counts for this page load. In the classic design, and on the
 * public pages, nothing is added to the document. Keep it in step with applyStoredInboxDesign.
 */
export const inboxDesignBootstrapScript = `(() => {
	try {
		const params = new URLSearchParams(location.search);
		const pick = (value, allowed) => (allowed.includes(value) ? value : null);
		const url = {
			design: pick(params.get("inbox"), ${JSON.stringify(DESIGNS)}),
			view: pick(params.get("view"), ${JSON.stringify(VIEWS)}),
		};
		window.__kiteInboxUrl = url;
		let design = url.design;
		let view = url.view;
		try {
			if (design) localStorage.setItem(${JSON.stringify(INBOX_DESIGN_STORAGE_KEY)}, design);
			else design = localStorage.getItem(${JSON.stringify(INBOX_DESIGN_STORAGE_KEY)});
			view = view || localStorage.getItem(${JSON.stringify(INBOX_VIEW_STORAGE_KEY)});
		} catch {}
		if (design !== "glass" || !new RegExp(${JSON.stringify(DESIGN_PATH.source)}).test(location.pathname)) return;
		const root = document.documentElement;
		root.setAttribute("data-design", "glass");
		if (new RegExp(${JSON.stringify(MAIL_VIEW_PATH.source)}).test(location.pathname)) {
			root.setAttribute("data-inbox", "glass");
			root.setAttribute("data-inbox-view", view === "lanes" ? "lanes" : "list");
		}
		const font = root.getAttribute("data-font");
		if (font && (font !== "opendyslexic" || root.getAttribute("data-font-scope") === "everywhere")) return;
		const preload = document.createElement("link");
		preload.rel = "preload";
		preload.setAttribute("as", "font");
		preload.type = "font/woff2";
		preload.crossOrigin = "anonymous";
		preload.href = ${JSON.stringify(GLASS_FONT_PRELOAD)};
		preload.setAttribute(${JSON.stringify(FONT_LINK_ATTRIBUTE)}, "fira-sans");
		document.head.append(preload);
	} catch {}
})();`;
