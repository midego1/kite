import assert from "node:assert/strict";
import test from "node:test";
import { bundleModules } from "./support/modules-bundle.mjs";

const { storedShortcutsPreference } = await bundleModules("kite-shortcuts-preference-", [
	["storedShortcutsPreference", "src/components/shortcuts/use-shortcuts-enabled-utils.ts"],
]);

test("the session answer decides whether the keys are on, with nothing left to load", () => {
	for (const enabled of [true, false]) {
		const session = { user: { keyboardShortcutsEnabled: enabled } };
		assert.deepEqual(storedShortcutsPreference(session, false), { enabled, isLoading: false, error: null });
		// A failed refresh keeps the answer the page already has.
		assert.deepEqual(storedShortcutsPreference(session, true), { enabled, isLoading: false, error: null });
	}
});

test("without a session answer the keys wait, and after a failed check they are on", () => {
	assert.deepEqual(storedShortcutsPreference(undefined, false), { enabled: false, isLoading: true, error: null });
	const failed = storedShortcutsPreference(undefined, true);
	assert.equal(failed.enabled, true);
	assert.equal(failed.isLoading, false);
	assert.match(failed.error, /shortcut settings/);
});
