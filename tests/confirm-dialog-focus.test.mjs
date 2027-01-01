import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { JSDOM } from "jsdom";
import { makeBundleDirectory } from "./support/bundle-directory.mjs";
import { root } from "./support/modules-bundle.mjs";

/**
 * After a question about a message being written the next key belongs to that message: on the page itself it would be a
 * mail shortcut, and `c` replaces the composer with an empty one.
 */
const outDir = makeBundleDirectory("kite-confirm-focus-");
after(() => rmSync(outDir, { recursive: true, force: true }));
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "https://mail.example.com/",
	pretendToBeVisual: true,
});
for (const key of [
	"window",
	"document",
	"HTMLElement",
	"Element",
	"Node",
	"NodeFilter",
	"Event",
	"CustomEvent",
	"KeyboardEvent",
	"MutationObserver",
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
	"localStorage",
	"HTMLInputElement",
	"DocumentFragment",
])
	globalThis[key] = key === "window" ? dom.window : dom.window[key];
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
await build({
	stdin: {
		contents: `
			export { ConfirmDialogHost } from "./src/components/ui/confirm-dialog.tsx";
			export { draftSeen } from "./src/components/compose/draft-versions.ts";
			export { useUnsavedNotice } from "./src/components/compose/use-unsaved-notice.ts";`,
		resolveDir: root,
		sourcefile: "confirm-focus-entry.js",
	},
	absWorkingDir: root,
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	sourcemap: "inline",
	platform: "browser",
	format: "esm",
	jsx: "automatic",
	external: ["react", "react/*", "react-dom", "react-dom/*"],
	alias: { "@": join(root, "src") },
	logLevel: "silent",
});
const { createElement: h, Fragment, act, useRef, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const kite = await import(pathToFileURL(join(outDir, "entry.mjs")).href);
const wait = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

function Composer({ other }) {
	const formRef = useRef(null);
	const [html, setHtml] = useState("Words");
	const [notice] = kite.useUnsavedNotice({
		formRef,
		unsaved: { message: "Changed", again: false, reason: "changed" },
		setUnsaved() {},
		draftId: "draft_1",
		storedAttachments: [],
		autosave: {
			otherVersion: () => "b",
			setOtherVersion() {},
			shown: () => "",
			withoutRemoved: (files) => files,
			markOpened() {},
			saveShown: async () => {},
		},
		showDraft: () => setHtml(other),
		listFiles() {},
		leaveDraft() {},
		reportError() {},
	});
	return h(
		"form",
		{ ref: formRef, tabIndex: -1 },
		notice.actions.map(({ label, run }) =>
			h("button", { key: label, type: "button", onClick: () => (formRef.current.focus(), void run()) }, label),
		),
		h("div", { contentEditable: "true", tabIndex: 0, dangerouslySetInnerHTML: { __html: html } }),
	);
}

for (const choice of ["Keep mine", "Show the other one"])
	for (const how of ["the choice", "Cancel", "Escape"])
		test(`${choice}, then ${how}: the focus is in the text of the message`, async (t) => {
			const fetchBefore = globalThis.fetch;
			globalThis.fetch = async () => Response.json({ draft: { id: "draft_1", version: "b", attachments: [] } });
			const reactRoot = createRoot(document.body.appendChild(document.createElement("div")));
			t.after(async () => {
				await act(async () => reactRoot.unmount());
				globalThis.fetch = fetchBefore;
			});
			await act(async () =>
				reactRoot.render(h(Fragment, null, h(Composer, { other: "Words" }), h(kite.ConfirmDialogHost))),
			);
			const button = (within, name) =>
				[...document.querySelectorAll(`${within} button`)].find(({ textContent }) => textContent === name);
			await act(async () => button("form", choice).click());
			await wait();
			const dialog = document.querySelector('[role="alertdialog"]');
			assert.ok(dialog.contains(document.activeElement), "the question has it meanwhile");
			await act(async () => {
				if (how === "Escape")
					document.activeElement.dispatchEvent(
						new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
					);
				else button('[role="alertdialog"]', how === "Cancel" ? how : choice).click();
			});
			await wait();
			assert.equal(document.querySelector('[role="alertdialog"]'), null);
			assert.equal(document.activeElement.textContent, "Words");
		});

for (const [name, other, before] of [
	["at the end of the text", "<div>First</div><div>Last</div>", "FirstLast"],
	["before the signature", '<div>First</div><div>Last</div><div data-kite-signature="1">Noor</div>', "FirstLast"],
	["after loose text before the signature", 'Last<div data-kite-signature="1">Noor</div>', "Last"],
	[
		"after the last words, not the white space of the markup",
		'<div>First</div><b>Last</b>\n<div data-kite-signature="1">Noor</div>',
		"FirstLast",
	],
	["before a signature alone", '<div data-kite-signature="1">Noor</div>', ""],
])
	test(`after Show the other one the cursor is ${name}`, async (t) => {
		const fetchBefore = globalThis.fetch;
		globalThis.fetch = async () => Response.json({ draft: { id: "draft_1", version: "b", attachments: [] } });
		const reactRoot = createRoot(document.body.appendChild(document.createElement("div")));
		t.after(async () => {
			await act(async () => reactRoot.unmount());
			globalThis.fetch = fetchBefore;
		});
		await act(async () => reactRoot.render(h(Fragment, null, h(Composer, { other }), h(kite.ConfirmDialogHost))));
		for (const within of ["form", '[role="alertdialog"]']) {
			const buttons = [...document.querySelectorAll(`${within} button`)];
			await act(async () => buttons.find(({ textContent }) => textContent === "Show the other one").click());
			await wait();
		}
		const text = document.querySelector("form [contenteditable]");
		assert.equal(document.activeElement, text);
		const upToCursor = document.createRange();
		upToCursor.setStart(text, 0);
		const { focusNode, focusOffset } = document.getSelection();
		upToCursor.setEnd(focusNode, focusOffset);
		assert.equal(upToCursor.toString(), before);
	});
