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

/**
 * Puts the stored choices on <html> again, after the account's layout arrived or another tab changed them. The
 * address of this page load still wins. `data-inbox` and `data-inbox-view` exist only in the glass design.
 */
export function applyStoredInboxDesign(): void {
	if (typeof document === "undefined") return;
	const url = (window as InboxWindow).__kiteInboxUrl;
	const root = document.documentElement;
	if ((url?.design ?? readItem(INBOX_DESIGN_STORAGE_KEY)) !== "glass") {
		root.removeAttribute("data-inbox");
		root.removeAttribute("data-inbox-view");
		return;
	}
	root.setAttribute("data-inbox", "glass");
	root.setAttribute("data-inbox-view", (url?.view ?? readItem(INBOX_VIEW_STORAGE_KEY)) === "lanes" ? "lanes" : "list");
}

/**
 * Runs in <head> before paint, after the appearance script (it reads `data-font`). `?inbox=glass` or
 * `?inbox=classic` is also remembered for this browser; `?view=` only counts for this page load. In the classic
 * design nothing is added to the document. Keep it in step with applyStoredInboxDesign.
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
		if (design !== "glass") return;
		const root = document.documentElement;
		root.setAttribute("data-inbox", "glass");
		root.setAttribute("data-inbox-view", view === "lanes" ? "lanes" : "list");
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
