import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

const { storedShortcutsPreference, withShortcutsEnabled } = await bundleModules("kite-shortcuts-preference-", [
	["storedShortcutsPreference, withShortcutsEnabled", "src/components/shortcuts/use-shortcuts-enabled-utils.ts"],
]);

test("the session answer decides whether the keys are on", () => {
	for (const enabled of [true, false]) {
		const session = { user: { keyboardShortcutsEnabled: enabled } };
		assert.deepEqual(storedShortcutsPreference(session, false), { enabled, turnedOff: !enabled, error: null });
		// A failed refresh keeps the answer the page already has.
		assert.deepEqual(storedShortcutsPreference(session, true), { enabled, turnedOff: !enabled, error: null });
	}
});

test("without a session answer the keys are off, also while a failed check is tried again", () => {
	assert.deepEqual(storedShortcutsPreference(undefined, false), { enabled: false, turnedOff: false, error: null });
	assert.deepEqual(storedShortcutsPreference(null, false), { enabled: false, turnedOff: false, error: null });
	const failed = storedShortcutsPreference(undefined, true);
	assert.equal(failed.enabled, false);
	// Nobody switched them off: the sidebar must not list what the palette's key reaches (it did during a sign-out).
	assert.equal(failed.turnedOff, false);
	assert.match(failed.error, /shortcut settings/);
});

test("a choice made here wins over the session's value, but does not stand in for a session", () => {
	const session = { user: { keyboardShortcutsEnabled: true } };
	assert.equal(storedShortcutsPreference(session, false, false).enabled, false);
	assert.equal(storedShortcutsPreference(undefined, true, true).enabled, false);
	assert.equal(storedShortcutsPreference({ ...session, fromLocalCopy: true }, true, true).enabled, false);
});

test("the local copy's session decides only until a session check fails", () => {
	for (const enabled of [true, false]) {
		const session = { user: { keyboardShortcutsEnabled: enabled }, fromLocalCopy: true };
		assert.deepEqual(storedShortcutsPreference(session, false), { enabled, turnedOff: !enabled, error: null });
		assert.equal(storedShortcutsPreference(session, true).enabled, false);
	}
});

test("a saved choice replaces the preference in the session and nothing else", () => {
	const session = { user: { id: "usr_1", keyboardShortcutsEnabled: true }, modules: ["drive"] };
	assert.deepEqual(withShortcutsEnabled(session, "usr_1", false), {
		user: { id: "usr_1", keyboardShortcutsEnabled: false },
		modules: ["drive"],
	});
	assert.equal(session.user.keyboardShortcutsEnabled, true);
	// The save ended after another account signed in.
	assert.equal(withShortcutsEnabled(session, "usr_2", false), session);
	assert.equal(withShortcutsEnabled(null, "usr_1", false), null);
	assert.equal(withShortcutsEnabled(undefined, "usr_1", false), undefined);
});
