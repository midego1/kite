import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { bundleModules } from "./support/modules-bundle.mjs";

// Tabs of two builds are open together for a while after a deploy. An older tab's notices name no account and are
// dropped, so its word that realtime works must not count either: this tab would stop looking for new mail itself.

const dom = new JSDOM("<div id='root'></div>", { url: "https://kite.test/inbox" });

/** The tabs of this browser listening to a channel, by its name. */
const channels = new Map();
class FakeChannel {
	constructor(name) {
		channels.set(name, [...(channels.get(name) ?? []), this]);
	}
	postMessage() {}
	close() {}
}
const say = (name, data) => {
	for (const channel of channels.get(name) ?? []) channel.onmessage({ data });
};

Object.assign(globalThis, {
	window: dom.window,
	document: dom.window.document,
	localStorage: dom.window.localStorage,
	sessionStorage: dom.window.sessionStorage,
	HTMLElement: dom.window.HTMLElement,
	Event: dom.window.Event,
	CustomEvent: dom.window.CustomEvent,
	StorageEvent: dom.window.StorageEvent,
	BroadcastChannel: FakeChannel,
	IS_REACT_ACT_ENVIRONMENT: true,
});
const locks = [];
Object.defineProperty(globalThis.navigator, "locks", {
	// Another tab leads, so this one never gets the lock.
	value: { request: (name) => new Promise(() => locks.push(name)) },
	configurable: true,
});

const { useMessagePolling } = await bundleModules("kite-realtime-tabs-", [
	["useMessagePolling", "src/hooks/use-message-polling.ts"],
]);

test("a tab follows the leader of its own build only, on a channel named like the lock", async () => {
	localStorage.setItem("kite-session-user", "user_a");
	let refreshes = 0;
	window.addEventListener("kite:messages-changed", () => (refreshes += 1));
	const page = createRoot(document.getElementById("root"));
	await act(() =>
		page.render(
			createElement(() => {
				useMessagePolling();
				return null;
			}),
		),
	);
	assert.equal(locks.length, 1);

	say("kite:realtime", { type: "status", connected: true });
	assert.equal(refreshes, 0, "an older tab is not believed");
	say(locks[0], { type: "status", connected: true });
	assert.equal(refreshes, 1, "connected through the leader: what was missed is loaded");
	await act(() => page.unmount());
});
