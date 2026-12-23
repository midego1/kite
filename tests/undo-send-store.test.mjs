import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { bundleModules } from "./support/modules-bundle.mjs";

// The bar of a message in its undo window: once the message is undone, sent or gone, nothing brings it back, whatever
// order the docked reply, the floating composer and the page mount and unmount in.

const dom = new JSDOM("<div id='root'></div>", { url: "https://kite.test/inbox" });
Object.assign(globalThis, {
	window: dom.window,
	document: dom.window.document,
	localStorage: dom.window.localStorage,
	sessionStorage: dom.window.sessionStorage,
	HTMLElement: dom.window.HTMLElement,
	Event: dom.window.Event,
	CustomEvent: dom.window.CustomEvent,
	StorageEvent: dom.window.StorageEvent,
	IS_REACT_ACT_ENVIRONMENT: true,
});

const kite = await bundleModules(
	"kite-undo-send-",
	[
		[
			"endHeldSend, failHeldSend, heldSends, offerUndoSend, openUndoneWith, undoHeldSend",
			"src/components/compose/undo-send-store.ts",
		],
		["useDockedSend", "src/components/compose/use-docked-send.ts"],
		["setClientSessionKey", "src/lib/auth/client.ts"],
		["hasOpenMessageOrUpload, settleTabAccount", "src/lib/auth/tab-account.ts"],
	],
	{ sourcemap: false },
);

const snapshot = { subject: "Re: plans" };
const message = (messageId) => ({ messageId, until: Date.now() + 10_000, snapshot });
const bars = () => kite.heldSends().map((item) => item.messageId);

/** What `/api/send/undo` answers, held until the test lets it go. */
let answer;
let asked;
beforeEach(() => {
	kite.settleTabAccount(null);
	localStorage.clear();
	kite.setClientSessionKey("user_a");
	kite.openUndoneWith(assert.fail);
	assert.deepEqual(bars(), []);
	asked = 0;
	globalThis.fetch = async () => {
		asked += 1;
		return new Promise((resolve) => {
			answer = (body, status = 200) => resolve(Response.json(body, { status }));
		});
	};
});
const requested = async () => {
	while (!asked) await new Promise((resolve) => setImmediate(resolve));
};

/** Long enough for every answer that is there to have been read. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 50, "nothing"));

/** A docked reply, as ComposeForm is one: `told` is how its message ended, and undone it can close itself at once. */
async function dock({ closesWhenUndone = false } = {}) {
	const told = [];
	let docked;
	const root = createRoot(document.getElementById("root"));
	let open = true;
	function Reply() {
		docked = kite.useDockedSend({
			undone: (draftId) => {
				told.push(["undone", draftId]);
				if (closesWhenUndone) unmount();
			},
			over: (toast) => told.push(["over", toast]),
		});
		return null;
	}
	function unmount() {
		if (open) root.unmount();
		open = false;
	}
	await act(() => root.render(createElement(Reply)));
	return { docked, told, unmount: () => act(unmount) };
}

test("a reply that closes with its own undo leaves no bar, and the tab has nothing unfinished", async () => {
	const reply = await dock({ closesWhenUndone: true });
	kite.offerUndoSend(message("m1"), "user_a", reply.docked);
	assert.equal(kite.hasOpenMessageOrUpload(), true);
	const undo = kite.undoHeldSend("m1");
	await requested();
	assert.deepEqual(bars(), ["m1"], "the bar stays while the request runs");
	answer({ draftId: "m1" });
	await act(() => undo);
	assert.deepEqual(reply.told, [["undone", "m1"]]);
	assert.deepEqual(bars(), []);
	assert.equal(kite.hasOpenMessageOrUpload(), false);
});

test("an undo answered after its reply was replaced opens the draft and leaves no bar", async () => {
	const reply = await dock();
	kite.offerUndoSend(message("m1"), "user_a", reply.docked);
	const opened = [];
	// The page as it was at the click must not open it: that one still had the reply docked.
	const forget = kite.openUndoneWith(assert.fail);
	const undo = kite.undoHeldSend("m1");
	await requested();
	await reply.unmount();
	kite.openUndoneWith((id) => opened.push(id));
	forget();
	assert.deepEqual(bars(), ["m1"], "still held, so still offered");
	answer({ draftId: "m1" });
	await undo;
	assert.deepEqual([opened, bars(), reply.told], [["m1"], [], []]);
});

test("a message sent now or whose time ran out loses its bar, before and after its reply is gone", async () => {
	for (const first of ["ends", "unmounts"]) {
		const reply = await dock();
		kite.offerUndoSend(message("m1"), "user_a", reply.docked);
		const sent = { type: "success", message: "Message sent" };
		if (first === "unmounts") await reply.unmount();
		kite.endHeldSend("m1", sent);
		await reply.unmount();
		assert.deepEqual(bars(), []);
		assert.deepEqual(reply.told, first === "ends" ? [["over", sent]] : []);
	}
});

test("a failed undo keeps the bar and can be tried again; an answer that it is gone removes it", async () => {
	kite.offerUndoSend(message("m1"), "user_a");
	for (const [status, left] of [
		[500, ["m1"]],
		[409, []],
	]) {
		asked = 0;
		const undo = kite.undoHeldSend("m1");
		void kite.undoHeldSend("m1");
		await requested();
		assert.equal(asked, 1, "a double click asks once");
		answer({ error: "No" }, status);
		await undo;
		assert.deepEqual(bars(), left);
	}
});

test("a time that runs out while the Undo is under way leaves the word to its answer", async () => {
	const sent = { type: "success", message: "Message sent" };
	for (const [body, status, told] of [
		[{ draftId: "m1" }, 200, ["undone", "m1"]],
		[{ error: "Too late" }, 409, ["over", { type: "error", message: "Too late" }]],
		[{ error: "Try again" }, 500, ["over", sent]],
	]) {
		asked = 0;
		const reply = await dock();
		kite.offerUndoSend(message("m1"), "user_a", reply.docked);
		const undo = kite.undoHeldSend("m1");
		await requested();
		kite.endHeldSend("m1", sent);
		assert.deepEqual(reply.told, [], "nothing is said before the answer");
		answer(body, status);
		await undo;
		assert.deepEqual([reply.told, bars()], [[told], []]);
		await reply.unmount();
	}
});

test("a refused message says so until it is dismissed, and only its own bar changes", () => {
	kite.offerUndoSend(message("m1"), "user_a");
	kite.offerUndoSend(message("m2"), "user_a");
	kite.failHeldSend("m1", "Refused");
	assert.deepEqual(
		kite.heldSends().map((item) => item.failed),
		["Refused", undefined],
	);
	kite.endHeldSend("m1", null);
	assert.deepEqual(bars(), ["m2"]);
	// An answer that comes late brings nothing back.
	kite.failHeldSend("m1", "Refused");
	assert.deepEqual(bars(), ["m2"]);
	kite.endHeldSend("m2", null);
});

test("another account in this tab sees no bar of the old one, and an undo under way opens nothing for it", async () => {
	const reply = await dock();
	kite.offerUndoSend(message("m1"), "user_a", reply.docked);
	kite.offerUndoSend(message("m2"), "user_a");
	const undo = kite.undoHeldSend("m1");
	await requested();
	kite.setClientSessionKey("user_b");
	assert.deepEqual([bars(), reply.told], [[], [["over", null]]]);
	answer({ draftId: "m1" });
	// What was asked as the old account is never answered to the page.
	assert.equal(await Promise.race([undo.then(() => "answered"), settled()]), "nothing");
	assert.deepEqual(reply.told, [["over", null]]);
	// Sent as the old account and answered only now.
	const told = reply.told.length;
	kite.offerUndoSend(message("m4"), "user_a", reply.docked);
	kite.offerUndoSend(message("m5"), "user_a");
	assert.deepEqual([bars(), reply.told.slice(told)], [[], [["over", null]]]);
	kite.offerUndoSend(message("m3"), "user_b");
	assert.equal(kite.hasOpenMessageOrUpload(), true, "the new account's own message is kept");
	kite.endHeldSend("m3", null);
	await reply.unmount();
});

test("back in the first account, the same message sent again can be undone, and its bar ends", async () => {
	const opened = [];
	kite.openUndoneWith((id) => opened.push(id));
	kite.offerUndoSend(message("m1"), "user_a");
	void kite.undoHeldSend("m1");
	await requested();
	const first = answer;
	// Its time runs out during the switch: that must not count for the message sent again.
	kite.endHeldSend("m1", null);
	kite.setClientSessionKey("user_b");
	assert.equal(kite.hasOpenMessageOrUpload(), false);
	kite.setClientSessionKey("user_a");

	kite.offerUndoSend(message("m1"), "user_a");
	assert.equal(kite.hasOpenMessageOrUpload(), true);
	asked = 0;
	const undo = kite.undoHeldSend("m1");
	await requested();
	first({ draftId: "m1" });
	await settled();
	assert.deepEqual([opened, bars()], [[], ["m1"]], "the answer to the first Undo is not this one's");
	answer({ draftId: "m1" });
	await undo;
	assert.deepEqual([opened, bars()], [["m1"], []]);

	kite.offerUndoSend(message("m1"), "user_a");
	kite.endHeldSend("m1", null);
	assert.deepEqual([bars(), kite.hasOpenMessageOrUpload()], [[], false]);
});

test("an Undo still unanswered when the message's time is up keeps its bar, but not the tab", async () => {
	kite.offerUndoSend(message("m1"), "user_a");
	const undo = kite.undoHeldSend("m1");
	await requested();
	assert.equal(kite.hasOpenMessageOrUpload(), true);
	kite.endHeldSend("m1", null);
	assert.deepEqual([bars(), kite.hasOpenMessageOrUpload()], [["m1"], false]);
	// Another message still held is worth staying for.
	kite.offerUndoSend(message("m2"), "user_a");
	assert.equal(kite.hasOpenMessageOrUpload(), true);
	kite.endHeldSend("m2", null);
	answer({ error: "Too late" }, 409);
	await undo;
	assert.deepEqual([bars(), kite.hasOpenMessageOrUpload()], [[], false]);
});
