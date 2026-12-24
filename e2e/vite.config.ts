import { defineConfig, mergeConfig, type Plugin } from "vite";
import appConfig from "../vite.config";
import { RESIZE_OBSERVER_NOTICE } from "./support/resize-observer-notice";

/** vinext's error overlay for the app router, a module only its dev server loads. */
const OVERLAY_MODULE = /\/vinext\/dist\/client\/dev-error-overlay\.js(?:\?|$)/;

/**
 * Keeps the browser's harmless ResizeObserver notice from raising the dev server's error overlay, which covers the page
 * for the rest of a test. The notice carries no error object; anything thrown does, whatever its text, so every other
 * script error, rejection and build error still raises the overlay.
 *
 * The listener travels with the overlay's own module, so only a page with an overlay has one. An init script would also
 * leave its listener in the sandboxed mail frame, where the browser may not run it: any error event there (a picture
 * that does not load) then logs "Blocked script execution", the very message specs watch for.
 */
function quietResizeObserverNotice(): Plugin {
	const listener = `window.addEventListener("error", (event) => {
	if (event.message === ${JSON.stringify(RESIZE_OBSERVER_NOTICE)} && !event.error) event.stopImmediatePropagation();
}, true);`;
	return {
		name: "kite-e2e:quiet-resize-observer-notice",
		apply: "serve",
		transform(code, id) {
			if (this.environment.name !== "client" || !OVERLAY_MODULE.test(id)) return;
			return { code: `${code}\n${listener}\n`, map: null };
		},
	};
}

/** The dev server of the e2e suite (playwright.config.ts): the app's own config plus the plugin above. */
export default defineConfig((env) => mergeConfig(appConfig(env), { plugins: [quietResizeObserverNotice()] }));
